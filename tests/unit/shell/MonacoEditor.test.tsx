import "@testing-library/jest-dom/vitest";

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const monacoHarness = vi.hoisted(() => {
  const model = { uri: { path: "/simulator.petrinet" } };
  return {
    editor: {
      focus: vi.fn(),
      layout: vi.fn(),
      getModel: vi.fn(() => model),
      revealRangeInCenter: vi.fn(),
      setSelection: vi.fn(),
    },
    monaco: {
      editor: { setModelMarkers: vi.fn() },
    },
    model,
  };
});

vi.mock("@monaco-editor/react", async () => {
  const React = await import("react");
  return {
    default: (props: {
      readonly onChange: (
        value: string | undefined,
        event: {
          readonly eol: string;
          readonly changes: readonly {
            readonly rangeOffset: number;
            readonly rangeLength: number;
            readonly text: string;
          }[];
        },
      ) => void;
      readonly onMount: (editor: unknown, monaco: unknown) => void;
      readonly value: string;
    }) => {
      React.useEffect(() => {
        props.onMount(monacoHarness.editor, monacoHarness.monaco);
      }, [props.onMount]);
      return React.createElement("textarea", {
        "aria-label": "mock Monaco",
        onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) =>
          props.onChange(event.currentTarget.value, {
            eol: "\n",
            changes: [{
              rangeOffset: 0,
              rangeLength: props.value.replaceAll("\r\n", "\n").length,
              text: event.currentTarget.value,
            }],
          }),
        value: props.value,
      });
    },
  };
});

import { DiagnosticList } from "../../../src/browser/components/DiagnosticList.js";
import {
  applyMonacoChangesToExactSource,
  type MonacoNavigation,
  PetrinetEditor,
} from "../../../src/browser/components/MonacoEditor.js";
import type { CompilerDiagnostic } from "../../../src/browser/diagnostics/types.js";

const diagnostic: CompilerDiagnostic = {
  code: "PN101",
  message: "exact compiler message",
  span: {
    source: "simulator.petrinet",
    start: { byteOffset: 0, line: 1, column: 1 },
    end: { byteOffset: 1, line: 1, column: 2 },
  },
};

describe("PetrinetEditor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("preserves untouched mixed line endings when Monaco reports an edit", () => {
    // given: exact source whose valid line endings differ within one document
    const source = "a\r\nb\nc\r\nd";
    const event = {
      eol: "\n",
      changes: [{ rangeOffset: 3, rangeLength: 0, text: "X" }],
    } as Parameters<typeof applyMonacoChangesToExactSource>[1];

    // when: Monaco inserts one character in its normalized text model
    const changed = applyMonacoChangesToExactSource(
      source,
      event,
      "a\nbX\nc\nd",
    );

    // then: only that character changes in the exact authoritative source
    expect(changed).toBe("a\r\nbX\nc\r\nd");
  });

  it("preserves a leading BOM that Monaco stores outside its model value", () => {
    // given: invalid-but-exact source with a leading BOM accepted through source control
    const source = "﻿abc";
    const event = {
      eol: "\n",
      changes: [{ rangeOffset: 1, rangeLength: 0, text: "X" }],
    } as Parameters<typeof applyMonacoChangesToExactSource>[1];

    // when: Monaco inserts one visible character after the first model character
    const changed = applyMonacoChangesToExactSource(source, event, "aXbc");

    // then: the editor change preserves the out-of-model BOM exactly
    expect(changed).toBe("﻿aXbc");
  });

  it("atomically replaces its marker owner and clears stale batches", async () => {
    const onSourceChange = vi.fn();
    const rendered = render(
      <PetrinetEditor
        diagnosticBatch={{ revision: 2, diagnostics: [diagnostic] }}
        onSourceChange={onSourceChange}
        revision={2}
        source="x"
        sourceId="simulator.petrinet"
      />,
    );
    await waitFor(() => expect(monacoHarness.monaco.editor.setModelMarkers)
      .toHaveBeenCalled());
    expect(monacoHarness.monaco.editor.setModelMarkers).toHaveBeenLastCalledWith(
      monacoHarness.model,
      "velocitron-petrinet",
      [expect.objectContaining({ code: "PN101", message: "exact compiler message" })],
    );

    rendered.rerender(
      <PetrinetEditor
        diagnosticBatch={{ revision: 1, diagnostics: [diagnostic] }}
        onSourceChange={onSourceChange}
        revision={2}
        source="x"
        sourceId="simulator.petrinet"
      />,
    );
    await waitFor(() => expect(monacoHarness.monaco.editor.setModelMarkers)
      .toHaveBeenLastCalledWith(
        monacoHarness.model,
        "velocitron-petrinet",
        [],
      ));

    fireEvent.change(screen.getByRole("textbox", { name: "mock Monaco" }), {
      target: { value: "changed" },
    });
    expect(onSourceChange).toHaveBeenCalledWith("changed");
  });

  it("provides focus, selection, and centered reveal navigation", async () => {
    const navigation: { current: MonacoNavigation | null } = { current: null };
    render(
      <PetrinetEditor
        diagnosticBatch={{ revision: 2, diagnostics: [] }}
        onNavigationReady={(ready) => {
          navigation.current = ready;
        }}
        onSourceChange={vi.fn()}
        revision={2}
        source="x"
        sourceId="simulator.petrinet"
      />,
    );
    await waitFor(() => expect(navigation.current).not.toBeNull());
    const range = {
      startLineNumber: 1,
      startColumn: 1,
      endLineNumber: 1,
      endColumn: 2,
    };
    navigation.current?.focusRange(range);
    navigation.current?.layout();
    expect(monacoHarness.editor.focus).toHaveBeenCalledOnce();
    expect(monacoHarness.editor.setSelection).toHaveBeenCalledWith(range);
    expect(monacoHarness.editor.revealRangeInCenter).toHaveBeenCalledWith(range);
    expect(monacoHarness.editor.layout).toHaveBeenCalledTimes(2);
  });

  it("lays Monaco out when its container ResizeObserver reports a change", async () => {
    const observe = vi.fn();
    const disconnect = vi.fn();
    let notifyResize = () => {};
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) {
        notifyResize = () => callback([], this as unknown as ResizeObserver);
      }

      observe = observe;
      disconnect = disconnect;
      unobserve = vi.fn();
    });
    render(
      <PetrinetEditor
        diagnosticBatch={{ revision: 2, diagnostics: [] }}
        onSourceChange={vi.fn()}
        revision={2}
        source="x"
        sourceId="simulator.petrinet"
      />,
    );
    await waitFor(() => expect(observe).toHaveBeenCalledOnce());
    notifyResize();
    expect(monacoHarness.editor.layout).toHaveBeenCalledTimes(2);
    cleanup();
    expect(disconnect).toHaveBeenCalledOnce();
  });
});

describe("DiagnosticList", () => {
  it("navigates from an accessible diagnostic control and retains help", () => {
    const onNavigate = vi.fn();
    render(
      <DiagnosticList
        sourceId="simulator.petrinet"
        diagnostics={[{ ...diagnostic, help: "exact compiler help" }]}
        onNavigate={onNavigate}
        source="x"
      />,
    );
    fireEvent.click(screen.getByRole("button", {
      name: "Go to PN101: exact compiler message",
    }));
    expect(onNavigate).toHaveBeenCalledWith({
      startLineNumber: 1,
      startColumn: 1,
      endLineNumber: 1,
      endColumn: 2,
    });
    expect(screen.getByText("exact compiler help")).toBeVisible();
  });

  it("shows foreign-source diagnostics but applies source identity to all navigation", () => {
    const onNavigate = vi.fn();
    render(
      <DiagnosticList
        diagnostics={[{
          ...diagnostic,
          span: { ...diagnostic.span, source: "imported.petrinet" },
          related: [
            {
              message: "same source",
              span: diagnostic.span,
            },
            {
              message: "foreign source",
              span: { ...diagnostic.span, source: "library.petrinet" },
            },
          ],
        }]}
        onNavigate={onNavigate}
        source="x"
        sourceId="simulator.petrinet"
      />,
    );
    expect(screen.getByRole("button", {
      name: "Go to PN101: exact compiler message",
    })).toBeDisabled();
    const sameSource = screen.getByRole("button", {
      name: "Go to related location: same source",
    });
    const foreignSource = screen.getByRole("button", {
      name: "Go to related location: foreign source",
    });
    expect(sameSource).toBeEnabled();
    expect(foreignSource).toBeDisabled();
    fireEvent.click(sameSource);
    expect(onNavigate).toHaveBeenCalledOnce();
    fireEvent.click(foreignSource);
    expect(onNavigate).toHaveBeenCalledOnce();
  });
});
