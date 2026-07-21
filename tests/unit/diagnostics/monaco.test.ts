import type * as Monaco from "monaco-editor";
import { describe, expect, it } from "vitest";

import {
  revisionDiagnosticsToMonacoMarkers,
  sourcePointToMonacoPosition,
  sourceSpanToMonacoRange,
} from "../../../src/browser/diagnostics/monaco.js";
import type { CompilerDiagnostic } from "../../../src/browser/diagnostics/types.js";

const source = "é😀x\r\nβ";
const sourceId = "simulator.petrinet";
const resource = { path: "/simulator.petrinet" } as Monaco.Uri;

const diagnostic: CompilerDiagnostic = {
  code: "PN202",
  message: "compiler message — unchanged",
  help: "compiler help — unchanged",
  span: {
    source: sourceId,
    start: { byteOffset: 2, line: 1, column: 2 },
    end: { byteOffset: 6, line: 1, column: 3 },
  },
  related: [{
    message: "related β location",
    span: {
      source: sourceId,
      start: { byteOffset: 9, line: 2, column: 1 },
      end: { byteOffset: 11, line: 2, column: 2 },
    },
  }],
};

describe("UTF-8/scalar to Monaco UTF-16 conversion", () => {
  it("maps adjacent non-ASCII scalar positions to UTF-16 columns", () => {
    expect(sourcePointToMonacoPosition(source, {
      byteOffset: 2,
      line: 1,
      column: 2,
    })).toEqual({ lineNumber: 1, column: 2 });
    expect(sourcePointToMonacoPosition(source, {
      byteOffset: 6,
      line: 1,
      column: 3,
    })).toEqual({ lineNumber: 1, column: 4 });
  });

  it("preserves CRLF and maps spans across exact unnormalized lines", () => {
    expect(sourceSpanToMonacoRange(source, {
      source: sourceId,
      start: { byteOffset: 6, line: 1, column: 3 },
      end: { byteOffset: 11, line: 2, column: 2 },
    })).toEqual({
      startLineNumber: 1,
      startColumn: 4,
      endLineNumber: 2,
      endColumn: 2,
    });
  });

  it("represents a zero-width EOF span without widening it", () => {
    expect(sourceSpanToMonacoRange(source, {
      source: sourceId,
      start: { byteOffset: 11, line: 2, column: 2 },
      end: { byteOffset: 11, line: 2, column: 2 },
    })).toEqual({
      startLineNumber: 2,
      startColumn: 2,
      endLineNumber: 2,
      endColumn: 2,
    });
  });

  it("rejects coordinates whose byte and scalar positions disagree", () => {
    expect(() => sourcePointToMonacoPosition(source, {
      byteOffset: 6,
      line: 1,
      column: 2,
    })).toThrow("disagree");
  });
});

describe("revision-tagged Monaco markers", () => {
  it("preserves compiler code/message and converts ordered related locations", () => {
    const markers = revisionDiagnosticsToMonacoMarkers(
      { revision: 4, diagnostics: [diagnostic] },
      4,
      sourceId,
      source,
      resource,
    );
    expect(markers).toEqual([{
      severity: 8,
      code: "PN202",
      message: "compiler message — unchanged",
      source: "Velocitron",
      startLineNumber: 1,
      startColumn: 2,
      endLineNumber: 1,
      endColumn: 4,
      relatedInformation: [{
        resource,
        message: "related β location",
        startLineNumber: 2,
        startColumn: 1,
        endLineNumber: 2,
        endColumn: 2,
      }],
    }]);
    expect(diagnostic.help).toBe("compiler help — unchanged");
  });

  it("discards an entire stale revision and malformed foreign markers", () => {
    expect(revisionDiagnosticsToMonacoMarkers(
      { revision: 3, diagnostics: [diagnostic] },
      4,
      sourceId,
      source,
      resource,
    )).toEqual([]);

    expect(revisionDiagnosticsToMonacoMarkers(
      {
        revision: 4,
        diagnostics: [{
          ...diagnostic,
          span: { ...diagnostic.span, source: "other.petrinet" },
        }],
      },
      4,
      sourceId,
      source,
      resource,
    )).toEqual([]);
  });
});
