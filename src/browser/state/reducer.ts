import {
  appendHistoryFork,
  createHistory,
  moveHistoryCursor,
} from "./history.js";
import type {
  CommittedSimulation,
  SimulationControlState,
  SimulatorAction,
  SimulatorState,
  SourceControlCompletion,
  SourceControlCompletionStatus,
  SourceRevision,
} from "./types.js";

const DEFAULT_VIEWPORT = { x: 0, y: 0, zoom: 1 } as const;

export function createInitialSimulatorState<
  Net = unknown,
  Geometry = unknown,
  Marking = unknown,
  FiringRecord = unknown,
>(
  source = "",
  sessionId: string | null = null,
): SimulatorState<Net, Geometry, Marking, FiringRecord> {
  return {
    current: {
      revision: 0,
      source,
      build: { status: "idle" },
      diagnostics: [],
    },
    retained: null,
    interaction: {
      viewport: DEFAULT_VIEWPORT,
      persistentTarget: null,
    },
    viewSelection: {
      generation: 0,
      pendingName: null,
      failure: null,
    },
    sourceControl: {
      sessionId,
      completion: null,
    },
    workspace: {
      activeFilePath: null,
      lastKnownSha: null,
    },
  };
}

export function nextSourceRevision(revision: SourceRevision): SourceRevision {
  if (!Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER) {
    throw new RangeError("Source revision cannot be incremented safely");
  }
  return revision + 1;
}

export function nextViewRequestGeneration(generation: number): number {
  if (
    !Number.isSafeInteger(generation) ||
    generation < 0 ||
    generation >= Number.MAX_SAFE_INTEGER
  ) {
    throw new RangeError("View request generation cannot be incremented safely");
  }
  return generation + 1;
}

export function isRetainedSnapshotStale<Net, Geometry, Marking, FiringRecord>(
  state: SimulatorState<Net, Geometry, Marking, FiringRecord>,
): boolean {
  return state.retained !== null &&
    state.retained.revision !== state.current.revision;
}

export function simulationControls<Net, Geometry, Marking, FiringRecord>(
  state: SimulatorState<Net, Geometry, Marking, FiringRecord>,
): SimulationControlState {
  if (state.retained === null) {
    return { enabled: false, reason: "No valid simulation is installed." };
  }
  if (state.retained.revision !== state.current.revision) {
    return {
      enabled: false,
      reason: `Showing last valid revision ${state.retained.revision}; current revision ${state.current.revision} is unresolved.`,
    };
  }
  if (state.current.build.status !== "ready") {
    return {
      enabled: false,
      reason: "The current revision is not ready for simulation.",
    };
  }
  return { enabled: true, reason: null };
}

function canMutateSimulation<Net, Geometry, Marking, FiringRecord>(
  state: SimulatorState<Net, Geometry, Marking, FiringRecord>,
  revision: SourceRevision,
): state is SimulatorState<Net, Geometry, Marking, FiringRecord> & {
  readonly retained: CommittedSimulation<Net, Geometry, Marking, FiringRecord>;
} {
  return state.retained !== null &&
    state.current.revision === revision &&
    state.retained.revision === revision &&
    state.current.build.status === "ready";
}

function editSource<Net, Geometry, Marking, FiringRecord>(
  state: SimulatorState<Net, Geometry, Marking, FiringRecord>,
  source: string,
): SimulatorState<Net, Geometry, Marking, FiringRecord> {
  return {
    ...state,
    current: {
      revision: nextSourceRevision(state.current.revision),
      source,
      build: { status: "idle" },
      diagnostics: [],
    },
    viewSelection: {
      ...state.viewSelection,
      pendingName: null,
      failure: null,
    },
  };
}

export function simulatorReducer<Net, Geometry, Marking, FiringRecord>(
  state: SimulatorState<Net, Geometry, Marking, FiringRecord>,
  action: SimulatorAction<Net, Geometry, Marking, FiringRecord>,
): SimulatorState<Net, Geometry, Marking, FiringRecord> {
  if (action.type === "source-edited") {
    const edited = editSource(state, action.source);
    const completion = state.sourceControl.completion;
    if (
      completion === null ||
      (completion.status !== "applied" && completion.status !== "unchanged")
    ) {
      return edited;
    }
    return {
      ...edited,
      sourceControl: {
        ...edited.sourceControl,
        completion: { ...completion, status: "superseded" },
      },
    };
  }

  if (action.type === "external-source-replaced") {
    const status: SourceControlCompletionStatus =
      action.expectedSessionId !== state.sourceControl.sessionId ||
        action.expectedRevision !== state.current.revision
        ? "conflict"
        : action.source === state.current.source
          ? "unchanged"
          : "applied";
    const completion: SourceControlCompletion = {
      commandId: action.commandId,
      status,
    };
    if (completion.status === "conflict" || completion.status === "unchanged") {
      return {
        ...state,
        sourceControl: { ...state.sourceControl, completion },
      };
    }
    const edited = editSource(state, action.source);
    return {
      ...edited,
      sourceControl: { ...edited.sourceControl, completion },
    };
  }

  if (action.type === "source-control-completion-acknowledged") {
    if (state.sourceControl.completion?.commandId !== action.commandId) {
      return state;
    }
    return {
      ...state,
      sourceControl: { ...state.sourceControl, completion: null },
    };
  }

  if (action.type === "workspace-file-opened") {
    const edited = editSource(state, action.source);
    return {
      ...edited,
      workspace: {
        activeFilePath: action.path,
        lastKnownSha: action.sha256,
      },
    };
  }

  if (action.type === "workspace-file-saved") {
    if (state.workspace.activeFilePath !== action.path) {
      return state;
    }
    return {
      ...state,
      workspace: { ...state.workspace, lastKnownSha: action.sha256 },
    };
  }

  if (action.type === "workspace-active-file-cleared") {
    if (state.workspace.activeFilePath === null) {
      return state;
    }
    return {
      ...state,
      workspace: { activeFilePath: null, lastKnownSha: null },
    };
  }

  if (action.type === "viewport-changed") {
    if (state.retained?.revision !== action.revision) {
      return state;
    }
    const { x, y, zoom } = action.viewport;
    if (![x, y, zoom].every(Number.isFinite) || zoom <= 0) {
      return state;
    }
    return {
      ...state,
      interaction: { ...state.interaction, viewport: action.viewport },
    };
  }

  if (action.type === "details-targeted") {
    if (state.retained?.revision !== action.revision) {
      return state;
    }
    return {
      ...state,
      interaction: {
        ...state.interaction,
        persistentTarget: action.target,
      },
    };
  }

  if (action.revision !== state.current.revision) {
    return state;
  }

  switch (action.type) {
    case "compile-started":
      return {
        ...state,
        current: {
          ...state.current,
          build: { status: "compiling" },
          diagnostics: [],
        },
      };

    case "compile-rejected":
      return {
        ...state,
        current: {
          ...state.current,
          build: { status: "invalid" },
          diagnostics: action.diagnostics,
        },
      };

    case "geometry-requested":
      return {
        ...state,
        current: {
          ...state.current,
          build: { status: "awaiting-geometry" },
          diagnostics: action.diagnostics,
        },
      };

    case "operation-failed":
      return {
        ...state,
        current: {
          ...state.current,
          build: {
            status: "operation-failed",
            operation: action.operation,
            message: action.message,
          },
          diagnostics: [],
        },
      };

    case "install-resolved": {
      const installation = action.installation;
      const history = createHistory<Marking, FiringRecord>(
        installation.marking,
        installation.enabledTransitions,
      );
      return {
        ...state,
        current: {
          ...state.current,
          build: { status: "ready" },
          diagnostics: [],
        },
        retained: {
          revision: action.revision,
          ...installation,
          marking: installation.marking,
          history,
        },
        interaction: {
          viewport: DEFAULT_VIEWPORT,
          persistentTarget: null,
        },
        viewSelection: {
          generation: 0,
          pendingName: null,
          failure: null,
        },
      };
    }

    case "view-requested":
      if (
        !canMutateSimulation(state, action.revision) ||
        !state.retained.availableViews.includes(action.selectedView) ||
        !Number.isSafeInteger(action.generation) ||
        action.generation !== state.viewSelection.generation + 1
      ) {
        return state;
      }
      return {
        ...state,
        viewSelection: {
          generation: action.generation,
          pendingName: action.selectedView,
          failure: null,
        },
      };

    case "view-installed":
      if (
        !canMutateSimulation(state, action.revision) ||
        action.generation !== state.viewSelection.generation ||
        action.selectedView !== state.viewSelection.pendingName ||
        !state.retained.availableViews.includes(action.selectedView)
      ) {
        return state;
      }
      return {
        ...state,
        retained: {
          ...state.retained,
          selectedView: action.selectedView,
          geometry: action.geometry,
          warnings: action.warnings,
        },
        viewSelection: {
          ...state.viewSelection,
          pendingName: null,
          failure: null,
        },
      };

    case "view-rejected":
      if (
        !canMutateSimulation(state, action.revision) ||
        action.generation !== state.viewSelection.generation ||
        action.selectedView !== state.viewSelection.pendingName
      ) {
        return state;
      }
      return {
        ...state,
        viewSelection: {
          ...state.viewSelection,
          pendingName: null,
          failure: {
            selectedView: action.selectedView,
            message: action.message,
          },
        },
      };

    case "marking-selected":
      if (
        !canMutateSimulation(state, action.revision) ||
        !state.retained.availableMarkings.some(
          (choice) => choice.name === action.selectedMarking,
        )
      ) {
        return state;
      }
      return {
        ...state,
        retained: {
          ...state.retained,
          selectedMarking: action.selectedMarking,
          marking: action.marking,
          enabledTransitions: action.enabledTransitions,
          history: createHistory<Marking, FiringRecord>(
            action.marking,
            action.enabledTransitions,
          ),
        },
      };

    case "marking-reset": {
      if (!canMutateSimulation(state, action.revision)) {
        return state;
      }
      const baseline = state.retained.history.snapshots[0];
      if (baseline === undefined) {
        return state;
      }
      return {
        ...state,
        retained: {
          ...state.retained,
          history: createHistory<Marking, FiringRecord>(
            baseline.marking,
            baseline.enabledTransitions,
          ),
          marking: baseline.marking,
          enabledTransitions: baseline.enabledTransitions,
        },
      };
    }

    case "history-moved": {
      if (!canMutateSimulation(state, action.revision)) {
        return state;
      }
      const history = moveHistoryCursor(state.retained.history, action.cursor);
      if (history === state.retained.history) {
        return state;
      }
      const snapshot = history.snapshots[history.cursor];
      if (snapshot === undefined) {
        return state;
      }
      return {
        ...state,
        retained: {
          ...state.retained,
          history,
          marking: snapshot.marking,
          enabledTransitions: snapshot.enabledTransitions,
        },
      };
    }

    case "fire-completed": {
      if (
        !canMutateSimulation(state, action.revision) ||
        action.expectedCursor !== state.retained.history.cursor
      ) {
        return state;
      }
      const history = appendHistoryFork(state.retained.history, {
        marking: action.marking,
        enabledTransitions: action.enabledTransitions,
        firing: action.firing,
      });
      return {
        ...state,
        retained: {
          ...state.retained,
          marking: action.marking,
          enabledTransitions: action.enabledTransitions,
          history,
        },
      };
    }
  }
}
