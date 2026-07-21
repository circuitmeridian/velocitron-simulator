import type {
  FiringRecord as CoreFiringRecord,
  Marking as CoreMarking,
  Net as CoreNet,
} from "@velocitron/core";
import {
  type Dispatch,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";

import {
  CanvasPanel,
  type CanvasPresentation,
  type FiringAnimation,
} from "./components/CanvasPanel.js";
import { DiagnosticList } from "./components/DiagnosticList.js";
import {
  PetrinetEditor,
  type MonacoNavigation,
} from "./components/MonacoEditor.js";
import { presentStructuralSnapshot } from "./simulation/presentation.js";
import type { LayoutGeometry } from "./layout/client.js";
import { ResizableWorkspace } from "./components/ResizableWorkspace.js";
import {
  createShareLinkManager,
  loadInitialSharedSource,
  type ShareLinkManager,
} from "./share/browser.js";
import {
  createSourceControlClient,
  createSourceControlSessionId,
  type SourceControlClient,
  type SourceControlConnectionStatus,
} from "./source-control/client.js";
import { WorkspacePanel } from "./components/WorkspacePanel.js";
import {
  createWorkspaceClient,
  fetchWorkspaceConfig,
  WorkspaceHttpError,
  type WorkspaceClient,
  type WorkspaceEvent,
  type WorkspaceFileEntry,
} from "./workspace/client.js";
import { createBrowserSimulatorEffects } from "./state/concrete.js";
import {
  loadAnimationsEnabled,
  storeAnimationsEnabled,
} from "./state/preferences.js";
import type { SimulatorEffects } from "./state/effects.js";
import {
  createInitialSimulatorState,
  simulationControls,
  nextViewRequestGeneration,
  simulatorReducer,
} from "./state/reducer.js";
import type {
  CommittedSimulation,
  SimulatorAction,
  SimulatorState,
} from "./state/types.js";

interface RevisionCommand {
  readonly revision: number;
}

interface TransitionCommand extends RevisionCommand {
  readonly transitionId: string;
  readonly cursor: number;
}

interface MarkingCommand extends RevisionCommand {
  readonly markingName: string;
}

interface ViewCommand extends RevisionCommand {
  readonly viewName: string;
  readonly generation: number;
}

interface ViewRequestOwner {
  readonly controller: AbortController;
  readonly generation: number;
}

/** Debounce for writing the active workspace file to disk, distinct from the
 * 250ms in-browser compile debounce so a save never front-runs a compile. */
const WORKSPACE_AUTOSAVE_MILLISECONDS = 500;

function sourceControlSessionId(): string | null {
  return typeof window === "undefined" ? null : createSourceControlSessionId();
}

function sourceControlStatusLabel(status: SourceControlConnectionStatus): string {
  switch (status) {
    case "checking":
      return "Source control: checking";
    case "disabled":
      return "Source control: off";
    case "connected":
      return "Source control: connected";
    case "retrying":
      return "Source control: reconnecting";
    case "error":
      return "Source control: unavailable";
  }
}

export interface AppProps<Net = unknown, Geometry = unknown, Marking = unknown, FiringRecord = unknown> {
  readonly sourceId?: string;
  readonly initialSource?: string;
  readonly effects?: SimulatorEffects<Net, Geometry, Marking, FiringRecord>;
  readonly presentSnapshot?: (
    snapshot: CommittedSimulation<Net, Geometry, Marking, FiringRecord>,
  ) => CanvasPresentation;
  readonly onFireRequested?: (command: TransitionCommand) => void;
  readonly onMarkingRequested?: (command: MarkingCommand) => void;
  readonly onViewRequested?: (command: ViewCommand) => void;
}

function viewFailureMessage(selectedView: string, error: unknown): string {
  const detail = error instanceof Error && error.message.trim() !== ""
    ? error.message.trim()
    : "The layout request failed without an error message.";
  return `View ${JSON.stringify(selectedView)} could not be prepared. Layout error: ${JSON.stringify(detail)}. The previous geometry remains in use.`;
}

function buildStatus<Net, Geometry, Marking, FiringRecord>(
  state: SimulatorState<Net, Geometry, Marking, FiringRecord>,
): string {
  const retainedLabel = state.retained !== null &&
    state.retained.revision !== state.current.revision
    ? ` Showing last valid revision ${state.retained.revision}.`
    : "";
  switch (state.current.build.status) {
    case "idle":
      return `Editor ready.${retainedLabel}`;
    case "compiling":
      return `Compiling revision ${state.current.revision}.${retainedLabel}`;
    case "awaiting-geometry":
      return `Preparing layout for revision ${state.current.revision}.${retainedLabel}`;
    case "invalid":
      return `Revision ${state.current.revision} has ${state.current.diagnostics.length} compiler diagnostic${state.current.diagnostics.length === 1 ? "" : "s"}.${retainedLabel}`;
    case "operation-failed":
      return `${state.current.build.message}${retainedLabel}`;
    case "ready":
      return state.viewSelection.failure?.message ??
        `Revision ${state.current.revision} is ready.`;
  }
}

function ControlButton({
  children,
  enabled,
  onActivate,
  reasonId,
}: {
  readonly children: ReactNode;
  readonly enabled: boolean;
  readonly onActivate: () => void;
  readonly reasonId?: string;
}) {
  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (!enabled) {
      event.preventDefault();
      return;
    }
    onActivate();
  };
  return (
    <button
      aria-describedby={!enabled ? reasonId : undefined}
      aria-disabled={!enabled}
      onClick={handleClick}
      type="button"
    >
      {children}
    </button>
  );
}

export function App<Net = unknown, Geometry = unknown, Marking = unknown, FiringRecord = unknown>({
  sourceId = "simulator.petrinet",
  initialSource = "",
  effects,
  presentSnapshot,
  onFireRequested,
  onMarkingRequested,
  onViewRequested,
}: AppProps<Net, Geometry, Marking, FiringRecord>) {
  type State = SimulatorState<Net, Geometry, Marking, FiringRecord>;
  type Action = SimulatorAction<Net, Geometry, Marking, FiringRecord>;
  const reducer = (state: State, action: Action): State =>
    simulatorReducer(state, action);
  const sourceControlSessionRef = useRef<string | null | undefined>(undefined);
  if (sourceControlSessionRef.current === undefined) {
    sourceControlSessionRef.current = sourceControlSessionId();
  }
  const sourceControlSession = sourceControlSessionRef.current;
  const initialSourceRef = useRef<{ readonly value: string } | null>(null);
  if (initialSourceRef.current === null) {
    let value = initialSource;
    if (typeof window !== "undefined") {
      try {
        value = loadInitialSharedSource(window.location) ?? value;
      } catch {
        // A malformed external fragment must not prevent the editor from loading.
      }
    }
    initialSourceRef.current = { value };
  }
  const [state, dispatch] = useReducer(
    reducer,
    initialSourceRef.current.value,
    (source) => createInitialSimulatorState<Net, Geometry, Marking, FiringRecord>(
      source,
      sourceControlSession,
    ),
  );
  const navigationRef = useRef<MonacoNavigation | null>(null);
  const viewRequestRef = useRef<ViewRequestOwner | null>(null);
  const workspaceClientRef = useRef<WorkspaceClient | null>(null);
  const resolvedEffects = useMemo(
    () => effects ?? createBrowserSimulatorEffects({
      sourceId,
      // Composition resolution (Agent C) reads sibling `.petrinet` files through
      // this hook; it stays a thin passthrough to the live workspace client so
      // the effects instance need not be rebuilt when the client (re)connects.
      workspace: {
        readFile: (path: string) => {
          const client = workspaceClientRef.current;
          if (client === null) {
            return Promise.reject(
              new Error("The workspace file reader is not connected."),
            );
          }
          return client.readFile(path);
        },
      },
    }) as unknown as SimulatorEffects<
      Net,
      Geometry,
      Marking,
      FiringRecord
    >,
    [effects, sourceId],
  );
  const installationOwnerRef = useRef<typeof resolvedEffects | null>(null);
  const shareManager = useMemo<ShareLinkManager | null>(() => {
    if (typeof window === "undefined") return null;
    return createShareLinkManager({
      clipboard: {
        async writeText(value) {
          if (navigator.clipboard === undefined) {
            throw new Error("Clipboard access is not available in this browser.");
          }
          await navigator.clipboard.writeText(value);
        },
      },
      debounceMilliseconds: 250,
      history: window.history,
      location: window.location,
      timer: {
        setTimeout: (callback, delay) => window.setTimeout(callback, delay),
        clearTimeout: (handle) => window.clearTimeout(handle as number),
      },
    });
  }, []);
  const [shareStatus, setShareStatus] = useState("");
  const [animationsEnabled, setAnimationsEnabled] = useState(loadAnimationsEnabled);
  const [firingAnimation, setFiringAnimation] = useState<FiringAnimation | null>(null);
  const sourceControlClientRef = useRef<SourceControlClient | null>(null);
  const [sourceControlStatus, setSourceControlStatus] =
    useState<SourceControlConnectionStatus>(
      sourceControlSession === null ? "disabled" : "checking",
    );

  // `null` until the workspace config request resolves; while null the app
  // renders the existing single-editor UX unchanged, so the disabled path
  // (config false, or no server) is byte-for-byte the pre-workspace behavior.
  const [workspaceEnabled, setWorkspaceEnabled] = useState<boolean | null>(null);
  const [workspaceFiles, setWorkspaceFiles] = useState<
    readonly WorkspaceFileEntry[]
  >([]);
  const [workspaceNotice, setWorkspaceNotice] = useState("");
  // Exact text of the bytes last read from / written to the active file; the
  // dirty check and echo suppression compare against it (see event handling).
  const savedWorkspaceSourceRef = useRef<string | null>(null);
  // Latest reducer/UI values the long-lived event loop and autosave timer read,
  // kept off the callback closures so a single registration sees fresh state.
  const workspaceActivePathRef = useRef<string | null>(null);
  const workspaceKnownShaRef = useRef<string | null>(null);
  const workspaceSourceRef = useRef<string>(state.current.source);
  workspaceActivePathRef.current = state.workspace.activeFilePath;
  workspaceKnownShaRef.current = state.workspace.lastKnownSha;
  workspaceSourceRef.current = state.current.source;

  useEffect(() => {
    if (sourceControlSession === null || typeof globalThis.fetch !== "function") {
      setSourceControlStatus("disabled");
      return;
    }
    const client = createSourceControlClient({
      sessionId: sourceControlSession,
      sourceId,
      fetch: globalThis.fetch.bind(globalThis),
      timer: {
        setTimeout: (callback, delay) => window.setTimeout(callback, delay),
        clearTimeout: (handle) => window.clearTimeout(handle as number),
      },
      onCommand(command) {
        if (command.kind !== "replace-source") return;
        dispatch({
          type: "external-source-replaced",
          commandId: command.commandId,
          expectedSessionId: sourceControlSession,
          expectedRevision: command.expectedRevision,
          source: command.source,
        });
      },
      onCompletionAcknowledged(commandId) {
        dispatch({
          type: "source-control-completion-acknowledged",
          commandId,
        });
      },
      onStatusChange: setSourceControlStatus,
    });
    sourceControlClientRef.current = client;
    return () => {
      sourceControlClientRef.current = null;
      client.dispose();
    };
  }, [sourceControlSession, sourceId]);

  useEffect(() => {
    const completion = state.sourceControl.completion;
    sourceControlClientRef.current?.publish({
      revision: state.current.revision,
      source: state.current.source,
      buildStatus: state.current.build.status,
      ...(completion === null ? {} : { completion }),
    });
  }, [
    state.current.build.status,
    state.current.revision,
    state.current.source,
    state.sourceControl.completion,
    sourceId,
  ]);

  useEffect(() => {
    let cancelled = false;
    void fetchWorkspaceConfig(
      typeof globalThis.fetch === "function"
        ? globalThis.fetch.bind(globalThis)
        : undefined,
    ).then(
      (config) => {
        if (!cancelled) setWorkspaceEnabled(config.enabled);
      },
      () => {
        if (!cancelled) setWorkspaceEnabled(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (workspaceEnabled !== true || typeof globalThis.fetch !== "function") {
      return undefined;
    }
    let cancelled = false;
    const client = createWorkspaceClient({
      fetch: globalThis.fetch.bind(globalThis),
      timer: {
        setTimeout: (callback, delay) => window.setTimeout(callback, delay),
        clearTimeout: (handle) => window.clearTimeout(handle as number),
      },
    });
    workspaceClientRef.current = client;

    const updateEntry = (
      entry: WorkspaceFileEntry,
    ): void => {
      setWorkspaceFiles((previous) => {
        const next = previous.filter((file) => file.path !== entry.path);
        next.push(entry);
        next.sort((left, right) =>
          left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
        );
        return next;
      });
    };

    const openFile = async (path: string): Promise<void> => {
      const read = await client.readFile(path);
      if (cancelled) return;
      savedWorkspaceSourceRef.current = read.source;
      dispatch({
        type: "workspace-file-opened",
        path: read.path,
        source: read.source,
        sha256: read.sha256,
      });
    };

    const handleEvents = (events: readonly WorkspaceEvent[]): void => {
      for (const event of events) {
        const isOpen = event.path === workspaceActivePathRef.current;
        if (event.kind === "deleted") {
          setWorkspaceFiles((previous) =>
            previous.filter((file) => file.path !== event.path),
          );
          if (isOpen) {
            setWorkspaceNotice(
              `"${event.path}" was deleted on disk. Autosave is paused and your buffer is preserved.`,
            );
            dispatch({ type: "workspace-active-file-cleared" });
          }
          continue;
        }
        const sha = event.sha256 ?? "";
        if (!isOpen) {
          updateEntry({ path: event.path, sha256: sha });
          continue;
        }
        // The open file changed on disk. Ignore our own write echo, and defer to
        // a pending local edit (last-write-wins: the queued autosave will win).
        if (sha === workspaceKnownShaRef.current) continue;
        updateEntry({ path: event.path, sha256: sha });
        if (workspaceSourceRef.current !== savedWorkspaceSourceRef.current) {
          continue;
        }
        void openFile(event.path).catch(() => {
          setWorkspaceNotice(`Could not reload "${event.path}" from disk.`);
        });
      }
    };

    const handleReset = (): void => {
      void (async () => {
        try {
          const listing = await client.listFiles();
          if (cancelled) return;
          setWorkspaceFiles(listing.files);
          const active = workspaceActivePathRef.current;
          if (active === null) return;
          if (listing.files.some((file) => file.path === active)) {
            await openFile(active);
          } else {
            setWorkspaceNotice(
              `"${active}" is no longer in the workspace. Autosave is paused and your buffer is preserved.`,
            );
            dispatch({ type: "workspace-active-file-cleared" });
          }
        } catch {
          if (!cancelled) {
            setWorkspaceNotice("Could not resynchronize with the workspace.");
          }
        }
      })();
    };

    void (async () => {
      try {
        const listing = await client.listFiles();
        if (cancelled) return;
        setWorkspaceFiles(listing.files);
        const first = listing.files[0];
        if (first !== undefined) {
          await openFile(first.path);
        } else if (workspaceSourceRef.current !== "") {
          // No files: ignore the initial share-hash source and empty the buffer.
          savedWorkspaceSourceRef.current = "";
          dispatch({ type: "source-edited", source: "" });
        }
        if (!cancelled) {
          client.startEvents(listing.cursor, handleEvents, handleReset);
        }
      } catch {
        if (!cancelled) {
          setWorkspaceNotice("Could not load the workspace file list.");
        }
      }
    })();

    return () => {
      cancelled = true;
      workspaceClientRef.current = null;
      client.dispose();
    };
  }, [workspaceEnabled, dispatch]);

  useEffect(() => {
    if (workspaceEnabled !== true) return undefined;
    const path = state.workspace.activeFilePath;
    if (path === null || state.current.source === savedWorkspaceSourceRef.current) {
      return undefined;
    }
    const pendingSource = state.current.source;
    const handle = window.setTimeout(() => {
      const client = workspaceClientRef.current;
      if (client === null) return;
      void client.saveFile(path, pendingSource).then(
        (result) => {
          savedWorkspaceSourceRef.current = pendingSource;
          setWorkspaceNotice("");
          dispatch({
            type: "workspace-file-saved",
            path: result.path,
            sha256: result.sha256,
          });
        },
        (error: unknown) => {
          if (error instanceof WorkspaceHttpError && error.status === 404) {
            // No-creation rule: a deleted open file must not be recreated by save.
            setWorkspaceNotice(
              `"${path}" was deleted on disk. Autosave is paused and your buffer is preserved.`,
            );
            dispatch({ type: "workspace-active-file-cleared" });
            return;
          }
          setWorkspaceNotice(
            `Could not save "${path}". Your latest edit will retry on the next change.`,
          );
        },
      );
    }, WORKSPACE_AUTOSAVE_MILLISECONDS);
    return () => window.clearTimeout(handle);
  }, [
    workspaceEnabled,
    state.workspace.activeFilePath,
    state.current.source,
    dispatch,
  ]);

  const openWorkspaceFile = (path: string): void => {
    const client = workspaceClientRef.current;
    if (client === null) return;
    // A disposed/replaced client marks this read stale: dispose() aborts the
    // request, and neither branch may dispatch into a torn-down session.
    const stale = (): boolean => workspaceClientRef.current !== client;
    void client.readFile(path).then(
      (read) => {
        if (stale()) return;
        savedWorkspaceSourceRef.current = read.source;
        setWorkspaceNotice("");
        dispatch({
          type: "workspace-file-opened",
          path: read.path,
          source: read.source,
          sha256: read.sha256,
        });
      },
      () => {
        if (stale()) return;
        setWorkspaceNotice(`Could not open "${path}" from the workspace.`);
      },
    );
  };

  useLayoutEffect(() => {
    dispatch({ type: "compile-started", revision: state.current.revision });
  }, [resolvedEffects, sourceId, state.current.revision]);

  useEffect(() => {
    const controller = new AbortController();
    const ownedDispatch: Dispatch<Action> = (action) => {
      if (
        controller.signal.aborted ||
        !("revision" in action) ||
        action.revision !== state.current.revision
      ) {
        return;
      }
      if (action.type === "install-resolved") {
        installationOwnerRef.current = resolvedEffects;
      }
      dispatch(action);
    };
    void resolvedEffects.resolveRevision({
      revision: state.current.revision,
      source: state.current.source,
      signal: controller.signal,
      dispatch: ownedDispatch,
      // Seam for Agent C: composition resolution keys sibling-file lookups off
      // the open file's path. `undefined` outside workspace mode keeps the
      // existing single-net pipeline (and composition rejection) unchanged.
      sourcePath: state.workspace.activeFilePath ?? undefined,
    });
    return () => controller.abort();
  }, [
    resolvedEffects,
    state.current.revision,
    state.current.source,
    state.workspace.activeFilePath,
  ]);

  useEffect(() => {
    shareManager?.schedule({
      revision: state.current.revision,
      source: state.current.source,
    });
  }, [shareManager, state.current.revision, state.current.source]);

  useEffect(() => () => shareManager?.cancel(), [shareManager]);

  useLayoutEffect(() => {
    viewRequestRef.current?.controller.abort();
    viewRequestRef.current = null;
    return () => {
      viewRequestRef.current?.controller.abort();
      viewRequestRef.current = null;
    };
  }, [resolvedEffects, state.current.revision]);

  const diagnosticBatch = useMemo(
    () => ({
      revision: state.current.revision,
      diagnostics: state.current.diagnostics,
    }),
    [state.current.diagnostics, state.current.revision],
  );
  const controls = simulationControls(state);
  const selectedTransition = state.interaction.persistentTarget?.kind === "transition"
    ? state.interaction.persistentTarget.id
    : null;
  const retained = state.retained;
  const history = retained?.history;
  const coreSnapshot = effects === undefined &&
      retained !== null &&
      installationOwnerRef.current === resolvedEffects
    ? retained as unknown as CommittedSimulation<
        CoreNet,
        LayoutGeometry,
        CoreMarking,
        CoreFiringRecord
      >
    : null;
  const presentation = useMemo<CanvasPresentation | null>(
    () => retained === null
      ? null
      : presentSnapshot !== undefined
        ? presentSnapshot(retained)
        : coreSnapshot === null
          ? null
          : presentStructuralSnapshot(coreSnapshot),
    [coreSnapshot, presentSnapshot, retained],
  );
  const transitionIsEnabled = selectedTransition !== null &&
    retained?.enabledTransitions.includes(selectedTransition) === true &&
    presentation?.enabledTransitions.includes(selectedTransition) === true;
  const simulationAdapterAvailable =
    resolvedEffects.fire !== undefined || onFireRequested !== undefined;
  const fireEnabled = controls.enabled &&
    transitionIsEnabled &&
    simulationAdapterAvailable;
  const canvasFireEnabled = controls.enabled && simulationAdapterAvailable;
  const status = buildStatus(state);
  const hasFutureHistory = history !== undefined &&
    history.cursor < history.snapshots.length - 1;
  const controlReason = controls.reason ??
    (selectedTransition === null
      ? "Select or focus a transition before firing."
      : !transitionIsEnabled
        ? `Transition ${selectedTransition} is not enabled at this marking.`
        : !simulationAdapterAvailable
          ? "Structural firing controls are awaiting their simulation adapter."
          : hasFutureHistory
            ? "Firing from this point will replace future history."
            : null);

  const transitionCommand = (transitionId: string): TransitionCommand | null => {
    if (retained === null) return null;
    return {
      revision: retained.revision,
      transitionId,
      cursor: retained.history.cursor,
    };
  };

  const requestTransitionFire = (transitionId: string) => {
    const command = transitionCommand(transitionId);
    if (
      command === null ||
      retained === null ||
      !controls.enabled ||
      !simulationAdapterAvailable ||
      !retained.enabledTransitions.includes(transitionId) ||
      presentation?.enabledTransitions.includes(transitionId) !== true
    ) {
      return;
    }
    const result = resolvedEffects.fire?.({
      revision: command.revision,
      marking: retained.marking,
      transitionId: command.transitionId,
      attempt: command.cursor,
    });
    if (result !== undefined) {
      dispatch({
        type: "fire-completed",
        revision: command.revision,
        expectedCursor: command.cursor,
        marking: result.marking,
        firing: result.firing,
        enabledTransitions: result.enabledTransitions,
      });
      const priorEnabled = presentation === null
        ? []
        : presentation.transitions
            .filter((transition) =>
              transition.enabled &&
              presentation.enabledTransitions.includes(transition.id)
            )
            .map((transition) => transition.id);
      setFiringAnimation((previous) => ({
        seq: (previous?.seq ?? 0) + 1,
        transitionId: command.transitionId,
        priorEnabled,
      }));
    }
    onFireRequested?.(command);
  };

  const workspaceMode = workspaceEnabled === true;
  const editor = (
    <div
      className={workspaceMode
        ? "editor-column editor-column--with-files"
        : "editor-column"}
    >
      {workspaceMode ? (
        <div className="workspace-file-region">
          <WorkspacePanel
            activeFilePath={state.workspace.activeFilePath}
            files={workspaceFiles}
            onOpenFile={openWorkspaceFile}
          />
          {workspaceNotice !== "" ? (
            <p
              aria-atomic="true"
              aria-live="polite"
              className="workspace-notice"
              role="status"
            >
              {workspaceNotice}
            </p>
          ) : null}
        </div>
      ) : null}
      <div className="editor-host">
        <PetrinetEditor
          diagnosticBatch={diagnosticBatch}
          onNavigationReady={(navigation) => {
            navigationRef.current = navigation;
          }}
          onSourceChange={(source) => {
            dispatch({ type: "source-edited", source });
          }}
          revision={state.current.revision}
          source={state.current.source}
          sourceId={sourceId}
        />
      </div>
      <DiagnosticList
        diagnostics={state.current.diagnostics}
        sourceId={sourceId}
        onNavigate={(range) => navigationRef.current?.focusRange(range)}
        source={state.current.source}
      />
    </div>
  );

  const canvas = (
    <div className="simulation-column">
      <nav aria-label="Simulation controls" className="simulation-controls">
        <label>
          Marking
          <select
            disabled={
              !controls.enabled ||
              retained === null ||
              (resolvedEffects.selectMarking === undefined && onMarkingRequested === undefined)
            }
            onChange={(event) => {
              if (retained === null) return;
              const markingName = event.currentTarget.value;
              const result = resolvedEffects.selectMarking?.(
                retained.revision,
                markingName,
              );
              if (result !== null && result !== undefined) {
                dispatch({
                  type: "marking-selected",
                  revision: retained.revision,
                  selectedMarking: markingName,
                  marking: result.marking,
                  enabledTransitions: result.enabledTransitions,
                });
              }
              onMarkingRequested?.({
                revision: retained.revision,
                markingName,
              });
            }}
            value={retained?.selectedMarking ?? "initial"}
          >
            {(retained?.availableMarkings ?? [{ name: "initial", origin: "empty-initial" as const }]).map(
              (choice) => (
                <option key={choice.name} value={choice.name}>
                  {choice.name === "initial" && choice.origin === "empty-initial"
                    ? "initial (empty)"
                    : choice.name}
                </option>
              ),
            )}
          </select>
        </label>
        <label>
          View
          <select
            disabled={
              !controls.enabled ||
              retained === null ||
              (resolvedEffects.resolveView === undefined && onViewRequested === undefined)
            }
            onChange={(event) => {
              if (retained === null) return;
              const viewName = event.currentTarget.value;
              const generation = nextViewRequestGeneration(
                state.viewSelection.generation,
              );
              dispatch({
                type: "view-requested",
                revision: retained.revision,
                selectedView: viewName,
                generation,
              });
              onViewRequested?.({
                revision: retained.revision,
                viewName,
                generation,
              });
              if (resolvedEffects.resolveView !== undefined) {
                viewRequestRef.current?.controller.abort();
                const controller = new AbortController();
                const requestOwner: ViewRequestOwner = Object.freeze({
                  controller,
                  generation,
                });
                viewRequestRef.current = requestOwner;
                void resolvedEffects.resolveView({
                  revision: retained.revision,
                  selectedView: viewName,
                  signal: controller.signal,
                }).then(
                  (result) => {
                    if (
                      controller.signal.aborted ||
                      viewRequestRef.current !== requestOwner ||
                      viewRequestRef.current.generation !== generation
                    ) {
                      return;
                    }
                    viewRequestRef.current = null;
                    dispatch({
                      type: "view-installed",
                      revision: retained.revision,
                      selectedView: viewName,
                      generation,
                      geometry: result.geometry,
                      warnings: result.warnings,
                    });
                  },
                  (error) => {
                    if (
                      controller.signal.aborted ||
                      viewRequestRef.current !== requestOwner ||
                      viewRequestRef.current.generation !== generation
                    ) {
                      return;
                    }
                    viewRequestRef.current = null;
                    dispatch({
                      type: "view-rejected",
                      revision: retained.revision,
                      selectedView: viewName,
                      generation,
                      message: viewFailureMessage(viewName, error),
                    });
                  },
                );
              }
            }}
            value={state.viewSelection.pendingName ?? retained?.selectedView ?? ""}
          >
            {retained === null || retained.availableViews.length === 0 ? (
              <option value="">Automatic layout</option>
            ) : retained.availableViews.map((viewName) => (
              <option key={viewName} value={viewName}>{viewName}</option>
            ))}
          </select>
        </label>
        <ControlButton
          enabled={fireEnabled}
          reasonId="simulation-controls-reason"
          onActivate={() => {
            if (selectedTransition !== null) {
              requestTransitionFire(selectedTransition);
            }
          }}
        >
          Fire selected transition
        </ControlButton>
        <ControlButton
          enabled={controls.enabled && retained !== null}
          onActivate={() => {
            if (retained !== null) {
              dispatch({ type: "marking-reset", revision: retained.revision });
            }
          }}
        >
          Reset marking
        </ControlButton>
        <ControlButton
          enabled={controls.enabled && history !== undefined && history.cursor > 0}
          onActivate={() => {
            if (retained !== null) {
              dispatch({
                type: "history-moved",
                revision: retained.revision,
                cursor: retained.history.cursor - 1,
              });
            }
          }}
        >
          Rewind
        </ControlButton>
        <ControlButton
          enabled={controls.enabled && history !== undefined && history.cursor < history.snapshots.length - 1}
          onActivate={() => {
            if (retained !== null) {
              dispatch({
                type: "history-moved",
                revision: retained.revision,
                cursor: retained.history.cursor + 1,
              });
            }
          }}
        >
          Forward
        </ControlButton>
        <ControlButton
          enabled={retained !== null}
          onActivate={() => {
            if (retained === null) return;
            dispatch({
              type: "viewport-changed",
              revision: retained.revision,
              viewport: { x: 0, y: 0, zoom: 1 },
            });
          }}
        >
          Reset pan and zoom
        </ControlButton>
        <label className="animation-toggle">
          Animations
          <input
            checked={animationsEnabled}
            onChange={(event) => {
              const enabled = event.currentTarget.checked;
              setAnimationsEnabled(enabled);
              storeAnimationsEnabled(enabled);
            }}
            type="checkbox"
          />
        </label>
      </nav>
      <p
        className="controls-reason"
        hidden={controlReason === null}
        id="simulation-controls-reason"
      >
        {controlReason}
      </p>
      <CanvasPanel
        historyEnabled={controls.enabled}
        currentRevision={state.current.revision}
        canFireTransitions={canvasFireEnabled}
        firingAnimation={animationsEnabled ? firingAnimation : null}
        onFireTransition={requestTransitionFire}
        onHistorySelect={(cursor) => {
          if (retained !== null && controls.enabled) {
            dispatch({
              type: "history-moved",
              revision: retained.revision,
              cursor,
            });
          }
        }}
        onTarget={(target) => {
          if (retained !== null) {
            dispatch({
              type: "details-targeted",
              revision: retained.revision,
              target,
            });
          }
        }}
        onViewportChange={(viewport) => {
          if (retained !== null) {
            dispatch({
              type: "viewport-changed",
              revision: retained.revision,
              viewport,
            });
          }
        }}
        presentation={presentation}
        retained={retained}
        viewport={state.interaction.viewport}
      />
    </div>
  );

  return (
    <main className="app-shell">
      <header className="app-header">
        <h1>Velocitron Simulator</h1>
        <div className="header-actions">
          <p
            aria-atomic="true"
            aria-live="polite"
            className="source-control-status"
            data-status={sourceControlStatus}
          >
            {sourceControlStatusLabel(sourceControlStatus)}
          </p>
          <button
            disabled={shareManager === null}
            onClick={() => {
              if (shareManager === null) return;
              shareManager.schedule({
                revision: state.current.revision,
                source: state.current.source,
              });
              void shareManager.copy().then(
                (link) => setShareStatus(link === undefined ? "" : "Link copied."),
                () => setShareStatus("Copy link failed."),
              );
            }}
            type="button"
          >
            Copy link
          </button>
          <p aria-atomic="true" aria-live="polite" className="share-status">
            {shareStatus}
          </p>
          <p aria-atomic="true" aria-live="polite" className="status-live" role="status">
            {status}
          </p>
        </div>
      </header>
      <ResizableWorkspace
        canvas={canvas}
        editor={editor}
        onSizeChange={() => navigationRef.current?.layout()}
      />
    </main>
  );
}
