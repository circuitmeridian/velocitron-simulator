import type { Dispatch } from "react";

import type {
  SimulatorAction,
  SourceRevision,
  StructuralWarning,
} from "./types.js";

export interface RevisionEffectRequest<Net, Geometry, Marking, FiringRecord> {
  readonly revision: SourceRevision;
  readonly source: string;
  readonly signal: AbortSignal;
  /**
   * Workspace-relative POSIX path of the source being compiled, when the
   * source is a workspace file. Enables composition ref resolution; absent in
   * the default single-editor mode.
   */
  readonly sourcePath?: string;
  readonly dispatch: Dispatch<
    SimulatorAction<Net, Geometry, Marking, FiringRecord>
  >;
}

export interface SimulationStepRequest<Marking> {
  readonly revision: SourceRevision;
  readonly marking: Marking;
  readonly attempt: number;
}

export interface FireEffectRequest<Marking> extends SimulationStepRequest<Marking> {
  readonly transitionId: string;
}

export interface FireEffectResult<Marking, FiringRecord> {
  readonly marking: Marking;
  readonly firing: FiringRecord;
  readonly enabledTransitions: readonly string[];
}

export interface MarkingEffectResult<Marking> {
  readonly marking: Marking;
  readonly enabledTransitions: readonly string[];
}

export interface ViewEffectRequest {
  readonly revision: SourceRevision;
  readonly selectedView: string;
  readonly signal: AbortSignal;
}

export interface ViewEffectResult<Geometry> {
  readonly geometry: Geometry;
  readonly warnings: readonly StructuralWarning[];
}

/**
 * Compiler/layout integration boundary. Implementations may emit intermediate
 * revision-tagged statuses, but only `install-resolved` commits a session.
 */
export interface SimulatorEffects<Net, Geometry, Marking, FiringRecord> {
  resolveRevision(
    request: RevisionEffectRequest<Net, Geometry, Marking, FiringRecord>,
  ): void | Promise<void>;
  fire?(
    request: FireEffectRequest<Marking>,
  ): FireEffectResult<Marking, FiringRecord>;
  enabledTransitions?(
    request: SimulationStepRequest<Marking>,
  ): readonly string[];
  selectMarking?(
    revision: SourceRevision,
    selectedMarking: string,
  ): MarkingEffectResult<Marking> | null;
  resolveView?(
    request: ViewEffectRequest,
  ): Promise<ViewEffectResult<Geometry>>;
}
