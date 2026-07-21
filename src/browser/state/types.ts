import type { CompilerDiagnostic } from "../diagnostics/types.js";

export type SourceRevision = number;

export type SourceControlCompletionStatus =
  | "applied"
  | "unchanged"
  | "conflict"
  | "superseded";

export interface SourceControlCompletion {
  readonly commandId: string;
  readonly status: SourceControlCompletionStatus;
}

export interface SourceControlReducerState {
  readonly sessionId: string | null;
  readonly completion: SourceControlCompletion | null;
}

/**
 * Reducer-visible workspace correlation state. `activeFilePath` is the file
 * whose bytes back the current editor buffer (POSIX-relative to the workspace
 * root), or `null` when no file is open (workspace disabled, or the open file
 * was deleted on disk). `lastKnownSha` is the sha256 of the bytes last read
 * from or written to that file; the event loop suppresses its own write echoes
 * and gates external reloads by comparing against it.
 */
export interface WorkspaceReducerState {
  readonly activeFilePath: string | null;
  readonly lastKnownSha: string | null;
}

export type AppOperationKind =
  | "composition-unsupported"
  | "compile-failed"
  | "resource-limit"
  | "layout-failed"
  | "cancelled";

export type CurrentBuildState =
  | { readonly status: "idle" }
  | { readonly status: "compiling" }
  | { readonly status: "awaiting-geometry" }
  | { readonly status: "invalid" }
  | {
      readonly status: "operation-failed";
      readonly operation: AppOperationKind;
      readonly message: string;
    }
  | { readonly status: "ready" };

export interface CurrentContributionState {
  readonly revision: SourceRevision;
  readonly source: string;
  readonly build: CurrentBuildState;
  readonly diagnostics: readonly CompilerDiagnostic[];
}

export type StructuralWarningKind =
  | "synthetic-handler"
  | "always-true-named-condition"
  | "layout-fallback";

export interface StructuralWarning {
  readonly kind: StructuralWarningKind;
  readonly message: string;
}

export interface MarkingChoice {
  readonly name: string;
  readonly origin: "authored-initial" | "empty-initial" | "named";
}

export interface HistorySnapshot<Marking, FiringRecord> {
  readonly marking: Marking;
  readonly enabledTransitions: readonly string[];
  readonly firing: FiringRecord | null;
}

export interface SimulationHistory<Marking, FiringRecord> {
  readonly snapshots: readonly HistorySnapshot<Marking, FiringRecord>[];
  readonly cursor: number;
}

/**
 * One resolved, internally consistent simulation. Net and geometry are opaque to
 * this reducer: their canonical validation and normalization remain owned by the
 * core/compiler and layout adapters.
 */
export interface CommittedSimulation<Net, Geometry, Marking, FiringRecord> {
  readonly revision: SourceRevision;
  readonly net: Net;
  readonly geometry: Geometry;
  readonly warnings: readonly StructuralWarning[];
  readonly availableViews: readonly string[];
  readonly selectedView: string | null;
  readonly availableMarkings: readonly MarkingChoice[];
  readonly selectedMarking: string;
  readonly marking: Marking;
  readonly enabledTransitions: readonly string[];
  readonly history: SimulationHistory<Marking, FiringRecord>;
}

export interface CanvasViewport {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}

export interface DetailsTarget {
  readonly kind: "place" | "transition" | "arc";
  readonly id: string;
}

export interface CanvasInteractionState {
  readonly viewport: CanvasViewport;
  readonly persistentTarget: DetailsTarget | null;
}

export interface ViewSelectionFailure {
  readonly selectedView: string;
  readonly message: string;
}

export interface ViewSelectionState {
  readonly generation: number;
  readonly pendingName: string | null;
  readonly failure: ViewSelectionFailure | null;
}

export interface SimulatorState<Net, Geometry, Marking, FiringRecord> {
  readonly current: CurrentContributionState;
  readonly retained: CommittedSimulation<Net, Geometry, Marking, FiringRecord> | null;
  readonly interaction: CanvasInteractionState;
  readonly viewSelection: ViewSelectionState;
  readonly sourceControl: SourceControlReducerState;
  readonly workspace: WorkspaceReducerState;
}

export interface ResolvedInstallation<Net, Geometry, Marking> {
  readonly net: Net;
  readonly geometry: Geometry;
  readonly warnings: readonly StructuralWarning[];
  readonly availableViews: readonly string[];
  readonly selectedView: string | null;
  readonly availableMarkings: readonly MarkingChoice[];
  readonly selectedMarking: string;
  readonly marking: Marking;
  readonly enabledTransitions: readonly string[];
}

export type SimulatorAction<Net, Geometry, Marking, FiringRecord> =
  | {
      readonly type: "source-edited";
      readonly source: string;
    }
  | {
      readonly type: "external-source-replaced";
      readonly commandId: string;
      readonly expectedSessionId: string;
      readonly expectedRevision: SourceRevision;
      readonly source: string;
    }
  | {
      readonly type: "source-control-completion-acknowledged";
      readonly commandId: string;
    }
  | {
      readonly type: "workspace-file-opened";
      readonly path: string;
      readonly source: string;
      readonly sha256: string;
    }
  | {
      readonly type: "workspace-file-saved";
      readonly path: string;
      readonly sha256: string;
    }
  | { readonly type: "workspace-active-file-cleared" }
  | { readonly type: "compile-started"; readonly revision: SourceRevision }
  | {
      readonly type: "compile-rejected";
      readonly revision: SourceRevision;
      readonly diagnostics: readonly CompilerDiagnostic[];
    }
  | {
      readonly type: "geometry-requested";
      readonly revision: SourceRevision;
      readonly diagnostics: readonly CompilerDiagnostic[];
    }
  | {
      readonly type: "operation-failed";
      readonly revision: SourceRevision;
      readonly operation: AppOperationKind;
      readonly message: string;
    }
  | {
      readonly type: "install-resolved";
      readonly revision: SourceRevision;
      readonly installation: ResolvedInstallation<Net, Geometry, Marking>;
    }
  | {
      readonly type: "view-requested";
      readonly revision: SourceRevision;
      readonly selectedView: string;
      readonly generation: number;
    }
  | {
      readonly type: "view-installed";
      readonly revision: SourceRevision;
      readonly selectedView: string;
      readonly generation: number;
      readonly geometry: Geometry;
      readonly warnings: readonly StructuralWarning[];
    }
  | {
      readonly type: "view-rejected";
      readonly revision: SourceRevision;
      readonly selectedView: string;
      readonly generation: number;
      readonly message: string;
    }
  | {
      readonly type: "marking-selected";
      readonly revision: SourceRevision;
      readonly selectedMarking: string;
      readonly marking: Marking;
      readonly enabledTransitions: readonly string[];
    }
  | { readonly type: "marking-reset"; readonly revision: SourceRevision }
  | {
      readonly type: "history-moved";
      readonly revision: SourceRevision;
      readonly cursor: number;
    }
  | {
      readonly type: "fire-completed";
      readonly revision: SourceRevision;
      readonly expectedCursor: number;
      readonly marking: Marking;
      readonly firing: FiringRecord;
      readonly enabledTransitions: readonly string[];
    }
  | {
      readonly type: "viewport-changed";
      readonly revision: SourceRevision;
      readonly viewport: CanvasViewport;
    }
  | {
      readonly type: "details-targeted";
      readonly revision: SourceRevision;
      readonly target: DetailsTarget | null;
    }

export interface SimulationControlState {
  readonly enabled: boolean;
  readonly reason: string | null;
}
