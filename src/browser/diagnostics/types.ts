import type { SourceRevision } from "../state/types.js";

export interface DiagnosticPoint {
  readonly byteOffset: number;
  readonly line: number;
  readonly column: number;
}

export interface DiagnosticSpan {
  readonly source: string;
  readonly start: DiagnosticPoint;
  readonly end: DiagnosticPoint;
}

export interface RelatedDiagnosticLocation {
  readonly message: string;
  readonly span: DiagnosticSpan;
}

/** Compiler-owned fields are carried without rewriting or normalization. */
export interface CompilerDiagnostic {
  readonly code: string;
  readonly message: string;
  readonly help?: string;
  readonly span: DiagnosticSpan;
  readonly related?: readonly RelatedDiagnosticLocation[];
}

export interface RevisionDiagnostics {
  readonly revision: SourceRevision;
  readonly diagnostics: readonly CompilerDiagnostic[];
}
