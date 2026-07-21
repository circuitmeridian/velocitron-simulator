import Editor, {
  type Monaco,
  type OnMount,
} from "@monaco-editor/react";
import { useCallback, useEffect, useRef } from "react";
import type * as MonacoTypes from "monaco-editor";

import {
  MONACO_MARKER_OWNER,
  revisionDiagnosticsToMonacoMarkers,
} from "../diagnostics/monaco.js";
import type { RevisionDiagnostics } from "../diagnostics/types.js";

export interface MonacoNavigation {
  focusRange(range: MonacoTypes.IRange): void;
  layout(): void;
}

export interface PetrinetEditorProps {
  readonly sourceId: string;
  readonly source: string;
  readonly revision: number;
  readonly diagnosticBatch: RevisionDiagnostics;
  readonly onSourceChange: (source: string) => void;
  readonly onNavigationReady?: (navigation: MonacoNavigation) => void;
}

function exactOffsetForModelOffset(
  source: string,
  modelEol: string,
  modelOffset: number,
): number {
  let exactOffset = 0;
  let normalizedOffset = 0;
  while (exactOffset < source.length && normalizedOffset < modelOffset) {
    const exactEolLength = source.startsWith("\r\n", exactOffset)
      ? 2
      : source[exactOffset] === "\n" || source[exactOffset] === "\r"
        ? 1
        : 0;
    if (exactEolLength === 0) {
      exactOffset += 1;
      normalizedOffset += 1;
      continue;
    }
    if (modelOffset < normalizedOffset + modelEol.length) {
      return exactOffset;
    }
    exactOffset += exactEolLength;
    normalizedOffset += modelEol.length;
  }
  return exactOffset;
}

function normalizeEols(source: string, modelEol: string): string {
  return source.replace(/\r\n|\r|\n/gu, modelEol);
}

export function applyMonacoChangesToExactSource(
  source: string,
  event: MonacoTypes.editor.IModelContentChangedEvent,
  modelValue: string,
): string {
  const bomCharacter = String.fromCharCode(0xfeff);
  const bom = source.startsWith(bomCharacter) ? bomCharacter : "";
  const sourceBody = source.slice(bom.length);
  let nextBody = sourceBody;
  const changes = [...event.changes].sort(
    (left, right) => right.rangeOffset - left.rangeOffset,
  );
  for (const change of changes) {
    const start = exactOffsetForModelOffset(
      sourceBody,
      event.eol,
      change.rangeOffset,
    );
    const end = exactOffsetForModelOffset(
      sourceBody,
      event.eol,
      change.rangeOffset + change.rangeLength,
    );
    nextBody = `${nextBody.slice(0, start)}${change.text}${nextBody.slice(end)}`;
  }
  return bom + (
    normalizeEols(nextBody, event.eol) === modelValue
      ? nextBody
      : modelValue
  );
}

export function PetrinetEditor({
  sourceId,
  source,
  revision,
  diagnosticBatch,
  onSourceChange,
  onNavigationReady,
}: PetrinetEditorProps) {
  const editorRef = useRef<MonacoTypes.editor.IStandaloneCodeEditor | null>(null);
  const monacoRef = useRef<Monaco | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const exactSourceRef = useRef(source);
  exactSourceRef.current = source;

  const layoutEditor = useCallback(() => {
    const editor = editorRef.current;
    const host = hostRef.current;
    if (editor === null || host === null) return;
    editor.layout({
      width: host.clientWidth,
      height: host.clientHeight,
    });
  }, []);

  const replaceMarkers = useCallback(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    const model = editor?.getModel();
    if (editor === null || monaco === null || model === null || model === undefined) {
      return;
    }
    const markers = revisionDiagnosticsToMonacoMarkers(
      diagnosticBatch,
      revision,
      sourceId,
      source,
      model.uri,
    );
    monaco.editor.setModelMarkers(model, MONACO_MARKER_OWNER, [...markers]);
  }, [diagnosticBatch, revision, source, sourceId]);

  useEffect(() => {
    replaceMarkers();
  }, [replaceMarkers]);

  useEffect(() => {
    const host = hostRef.current;
    if (host === null || typeof ResizeObserver === "undefined") {
      return undefined;
    }
    const observer = new ResizeObserver(layoutEditor);
    observer.observe(host);
    return () => observer.disconnect();
  }, [layoutEditor]);

  const handleMount: OnMount = useCallback(
    (editor, monaco) => {
      editorRef.current = editor;
      monacoRef.current = monaco;
      layoutEditor();
      const navigation: MonacoNavigation = {
        focusRange(range) {
          editor.focus();
          editor.setSelection(range);
          editor.revealRangeInCenter(range);
        },
        layout() {
          layoutEditor();
        },
      };
      onNavigationReady?.(navigation);

      const model = editor.getModel();
      if (model !== null) {
        const markers = revisionDiagnosticsToMonacoMarkers(
          diagnosticBatch,
          revision,
          sourceId,
          source,
          model.uri,
        );
        monaco.editor.setModelMarkers(model, MONACO_MARKER_OWNER, [...markers]);
      }
    },
    [diagnosticBatch, layoutEditor, onNavigationReady, revision, source, sourceId],
  );

  return (
    <div className="monaco-editor-container" ref={hostRef}>
      <Editor
        defaultLanguage="velocitron-petrinet"
        height="100%"
        onChange={(value, event) => {
          const next = applyMonacoChangesToExactSource(
            exactSourceRef.current,
            event,
            value ?? "",
          );
          exactSourceRef.current = next;
          onSourceChange(next);
        }}
        onMount={handleMount}
        options={{
          accessibilitySupport: "on",
          ariaLabel: "Petri net source editor",
          automaticLayout: false,
          minimap: { enabled: false },
          scrollBeyondLastLine: false,
          tabSize: 2,
        }}
        path={sourceId}
        value={source}
        width="100%"
      />
    </div>
  );
}
