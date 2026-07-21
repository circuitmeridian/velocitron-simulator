import type * as Monaco from "monaco-editor";

import type {
  CompilerDiagnostic,
  DiagnosticPoint,
  DiagnosticSpan,
  RevisionDiagnostics,
} from "./types.js";

export const MONACO_MARKER_OWNER = "velocitron-petrinet";
const MONACO_ERROR_SEVERITY = 8 as Monaco.MarkerSeverity;

interface IndexedPosition extends Monaco.IPosition {
  readonly byteOffset: number;
  readonly scalarLineNumber: number;
  readonly scalarColumn: number;
}

function scalarKey(line: number, column: number): string {
  return `${line}:${column}`;
}

function utf8Width(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

/** Indexes exact JS text without newline or Unicode normalization. */
class SourceTextIndex {
  readonly #byByteOffset = new Map<number, IndexedPosition>();
  readonly #byScalarPosition = new Map<string, IndexedPosition>();

  constructor(source: string) {
    let utf16Offset = 0;
    let byteOffset = 0;
    let lineNumber = 1;
    let scalarColumn = 1;
    let monacoColumn = 1;

    const record = () => {
      const position: IndexedPosition = {
        byteOffset,
        lineNumber,
        column: monacoColumn,
        scalarLineNumber: lineNumber,
        scalarColumn,
      };
      this.#byByteOffset.set(byteOffset, position);
      this.#byScalarPosition.set(scalarKey(lineNumber, scalarColumn), position);
    };

    record();
    while (utf16Offset < source.length) {
      const codePoint = source.codePointAt(utf16Offset);
      if (codePoint === undefined) break;
      const utf16Width = codePoint > 0xffff ? 2 : 1;

      if (codePoint === 0x0d && source.charCodeAt(utf16Offset + 1) === 0x0a) {
        utf16Offset += 1;
        byteOffset += 1;
        scalarColumn += 1;
        record();

        utf16Offset += 1;
        byteOffset += 1;
        lineNumber += 1;
        scalarColumn = 1;
        monacoColumn = 1;
        record();
        continue;
      }

      utf16Offset += utf16Width;
      byteOffset += utf8Width(codePoint);
      if (codePoint === 0x0a || codePoint === 0x0d) {
        lineNumber += 1;
        scalarColumn = 1;
        monacoColumn = 1;
      } else {
        scalarColumn += 1;
        monacoColumn += utf16Width;
      }
      record();
    }
  }

  position(point: DiagnosticPoint): Monaco.IPosition {
    if (
      !Number.isSafeInteger(point.byteOffset) ||
      !Number.isSafeInteger(point.line) ||
      !Number.isSafeInteger(point.column) ||
      point.byteOffset < 0 ||
      point.line < 1 ||
      point.column < 1
    ) {
      throw new RangeError("Diagnostic point contains invalid source coordinates");
    }
    const bytePosition = this.#byByteOffset.get(point.byteOffset);
    const scalarPosition = this.#byScalarPosition.get(
      scalarKey(point.line, point.column),
    );
    if (bytePosition === undefined || scalarPosition === undefined) {
      throw new RangeError("Diagnostic point is outside the exact source text");
    }
    if (
      bytePosition.lineNumber !== scalarPosition.lineNumber ||
      bytePosition.column !== scalarPosition.column
    ) {
      throw new RangeError(
        "Diagnostic byte offset and Unicode-scalar position disagree",
      );
    }
    return {
      lineNumber: bytePosition.lineNumber,
      column: bytePosition.column,
    };
  }
}

export function sourcePointToMonacoPosition(
  source: string,
  point: DiagnosticPoint,
): Monaco.IPosition {
  return new SourceTextIndex(source).position(point);
}

function rangeFromIndex(index: SourceTextIndex, span: DiagnosticSpan): Monaco.IRange {
  if (span.end.byteOffset < span.start.byteOffset) {
    throw new RangeError("Diagnostic span end precedes its start");
  }
  const start = index.position(span.start);
  const end = index.position(span.end);
  return {
    startLineNumber: start.lineNumber,
    startColumn: start.column,
    endLineNumber: end.lineNumber,
    endColumn: end.column,
  };
}

export function sourceSpanToMonacoRange(
  source: string,
  span: DiagnosticSpan,
): Monaco.IRange {
  return rangeFromIndex(new SourceTextIndex(source), span);
}

function markerFromDiagnostic(
  diagnostic: CompilerDiagnostic,
  sourceId: string,
  sourceIndex: SourceTextIndex,
  resource: Monaco.Uri,
): Monaco.editor.IMarkerData | null {
  if (diagnostic.span.source !== sourceId) {
    return null;
  }
  try {
    const range = rangeFromIndex(sourceIndex, diagnostic.span);
    const relatedInformation = diagnostic.related
      ?.filter((related) => related.span.source === sourceId)
      .flatMap((related) => {
        try {
          return [{
            resource,
            message: related.message,
            ...rangeFromIndex(sourceIndex, related.span),
          }];
        } catch {
          return [];
        }
      });
    return {
      severity: MONACO_ERROR_SEVERITY,
      code: diagnostic.code,
      message: diagnostic.message,
      source: "Velocitron",
      ...range,
      ...(relatedInformation === undefined || relatedInformation.length === 0
        ? {}
        : { relatedInformation }),
    };
  } catch {
    return null;
  }
}

/** A stale diagnostic batch always replaces the owner with an empty marker set. */
export function revisionDiagnosticsToMonacoMarkers(
  batch: RevisionDiagnostics,
  currentRevision: number,
  sourceId: string,
  exactSource: string,
  resource: Monaco.Uri,
): readonly Monaco.editor.IMarkerData[] {
  if (batch.revision !== currentRevision) {
    return [];
  }
  const sourceIndex = new SourceTextIndex(exactSource);
  return batch.diagnostics.flatMap((diagnostic) => {
    const marker = markerFromDiagnostic(
      diagnostic,
      sourceId,
      sourceIndex,
      resource,
    );
    return marker === null ? [] : [marker];
  });
}
