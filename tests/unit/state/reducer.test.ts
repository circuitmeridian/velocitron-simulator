import { describe, expect, it } from "vitest";

import {
  createInitialSimulatorState,
  nextViewRequestGeneration,
  simulationControls,
  simulatorReducer,
} from "../../../src/browser/state/reducer.js";
import type {
  ResolvedInstallation,
  SimulatorAction,
  SimulatorState,
} from "../../../src/browser/state/types.js";

type State = SimulatorState<{ id: string }, { id: string }, string, string>;
type Action = SimulatorAction<{ id: string }, { id: string }, string, string>;

const installation: ResolvedInstallation<{ id: string }, { id: string }, string> = {
  net: { id: "net-1" },
  geometry: { id: "geometry-1" },
  warnings: [{ kind: "synthetic-handler", message: "Handlers are synthetic." }],
  availableViews: ["default", "wide"],
  selectedView: "default",
  availableMarkings: [
    { name: "initial", origin: "empty-initial" },
    { name: "ready", origin: "named" },
  ],
  selectedMarking: "initial",
  marking: "root",
  enabledTransitions: ["t"],
};

function reduce(state: State, action: Action): State {
  return simulatorReducer(state, action);
}

function installedState(): State {
  let state = createInitialSimulatorState<
    { id: string },
    { id: string },
    string,
    string
  >();
  state = reduce(state, { type: "source-edited", source: "net x" });
  state = reduce(state, { type: "compile-started", revision: 1 });
  return reduce(state, { type: "install-resolved", revision: 1, installation });
}

describe("simulatorReducer workspace file actions", () => {
  it("opens a workspace file as a new edited revision and records the sha", () => {
    // given: an installed simulation on revision 1
    const state = installedState();

    // when: a workspace file is opened
    const opened = reduce(state, {
      type: "workspace-file-opened",
      path: "sub/dir/net.petrinet",
      source: "net Opened {}\n",
      sha256: "sha-opened",
    });

    // then: the source swaps in through a fresh revision (compile pipeline resets)
    expect(opened.current).toEqual({
      revision: 2,
      source: "net Opened {}\n",
      build: { status: "idle" },
      diagnostics: [],
    });
    // and: the active file and its sha are tracked for echo suppression
    expect(opened.workspace).toEqual({
      activeFilePath: "sub/dir/net.petrinet",
      lastKnownSha: "sha-opened",
    });
    // and: view selection resets like any other edit
    expect(opened.viewSelection.pendingName).toBeNull();
  });

  it("records a save sha for the active file without bumping the revision", () => {
    // given: an open workspace file
    let state = reduce(createInitialSimulatorState<
      { id: string },
      { id: string },
      string,
      string
    >(), {
      type: "workspace-file-opened",
      path: "a.petrinet",
      source: "net A {}\n",
      sha256: "sha-open",
    });
    const openedRevision = state.current.revision;

    // when: a save of the active file completes
    state = reduce(state, {
      type: "workspace-file-saved",
      path: "a.petrinet",
      sha256: "sha-saved",
    });

    // then: only the known sha advances; the buffer revision is untouched
    expect(state.workspace).toEqual({
      activeFilePath: "a.petrinet",
      lastKnownSha: "sha-saved",
    });
    expect(state.current.revision).toBe(openedRevision);
  });

  it("ignores a save whose path is not the active file", () => {
    // given: an open workspace file
    const state = reduce(createInitialSimulatorState<
      { id: string },
      { id: string },
      string,
      string
    >(), {
      type: "workspace-file-opened",
      path: "a.petrinet",
      source: "net A {}\n",
      sha256: "sha-open",
    });

    // when: a stale save for a different file arrives
    const next = reduce(state, {
      type: "workspace-file-saved",
      path: "other.petrinet",
      sha256: "sha-other",
    });

    // then: the active file's sha is left untouched
    expect(next).toBe(state);
  });

  it("clears the active file on delete while preserving the editor buffer", () => {
    // given: an open, edited workspace file
    let state = reduce(createInitialSimulatorState<
      { id: string },
      { id: string },
      string,
      string
    >(), {
      type: "workspace-file-opened",
      path: "a.petrinet",
      source: "net A {}\n",
      sha256: "sha-open",
    });
    state = reduce(state, { type: "source-edited", source: "net A { edited }\n" });
    const editedBuffer = state.current;

    // when: the open file is deleted on disk
    const cleared = reduce(state, { type: "workspace-active-file-cleared" });

    // then: no file is active but the buffer survives verbatim
    expect(cleared.workspace).toEqual({
      activeFilePath: null,
      lastKnownSha: null,
    });
    expect(cleared.current).toBe(editedBuffer);
  });
});

describe("simulatorReducer revision installation", () => {
  it("rejects stale results and installs a complete result atomically", () => {
    let state = createInitialSimulatorState<
      { id: string },
      { id: string },
      string,
      string
    >();
    state = reduce(state, { type: "source-edited", source: "one" });
    state = reduce(state, { type: "compile-started", revision: 1 });
    state = reduce(state, {
      type: "geometry-requested",
      revision: 1,
      diagnostics: [],
    });
    expect(state.retained).toBeNull();

    state = reduce(state, { type: "source-edited", source: "two" });
    const beforeStaleResult = state;
    state = reduce(state, {
      type: "install-resolved",
      revision: 1,
      installation,
    });
    expect(state).toBe(beforeStaleResult);

    state = reduce(state, {
      type: "install-resolved",
      revision: 2,
      installation,
    });
    expect(state.retained).toEqual({
      revision: 2,
      ...installation,
      history: {
        cursor: 0,
        snapshots: [{
          marking: "root",
          enabledTransitions: ["t"],
          firing: null,
        }],
      },
    });
    expect(state.current).toMatchObject({
      revision: 2,
      build: { status: "ready" },
      diagnostics: [],
    });
  });

  it("marks retained output stale immediately on edit and resets current facts", () => {
    let state = installedState();
    state = reduce(state, {
      type: "viewport-changed",
      revision: 1,
      viewport: { x: 12, y: -4, zoom: 1.5 },
    });
    state = reduce(state, {
      type: "details-targeted",
      revision: 1,
      target: { kind: "place", id: "queue" },
    });
    state = reduce(state, { type: "source-edited", source: "changed" });

    expect(state.current).toEqual({
      revision: 2,
      source: "changed",
      build: { status: "idle" },
      diagnostics: [],
    });
    expect(state.retained?.revision).toBe(1);
    expect(state.interaction).toMatchObject({
      viewport: { x: 12, y: -4, zoom: 1.5 },
      persistentTarget: { kind: "place", id: "queue" },
    });
    expect(simulationControls(state)).toEqual({
      enabled: false,
      reason: "Showing last valid revision 1; current revision 2 is unresolved.",
    });

    const staleSimulationAction = reduce(state, {
      type: "marking-reset",
      revision: 1,
    });
    expect(staleSimulationAction).toBe(state);

    const pannedWhileStale = reduce(state, {
      type: "viewport-changed",
      revision: 1,
      viewport: { x: 20, y: 5, zoom: 2 },
    });
    expect(pannedWhileStale.interaction.viewport).toEqual({ x: 20, y: 5, zoom: 2 });

    state = reduce(pannedWhileStale, {
      type: "install-resolved",
      revision: 2,
      installation: {
        ...installation,
        geometry: { id: "geometry-2" },
      },
    });
    expect(state.interaction).toEqual({
      viewport: { x: 0, y: 0, zoom: 1 },
      persistentTarget: null,
    });
    expect(state.retained?.revision).toBe(2);
  });

  it("keeps compiler diagnostics separate from app operation statuses", () => {
    let state = installedState();
    state = reduce(state, { type: "source-edited", source: "bad" });
    state = reduce(state, {
      type: "compile-rejected",
      revision: 2,
      diagnostics: [{
        code: "PN101",
        message: "exact message",
        help: "exact help",
        span: {
          source: "simulator.petrinet",
          start: { byteOffset: 0, line: 1, column: 1 },
          end: { byteOffset: 0, line: 1, column: 1 },
        },
      }],
    });
    expect(state.current.build.status).toBe("invalid");
    expect(state.current.diagnostics[0]?.message).toBe("exact message");

    state = reduce(state, {
      type: "operation-failed",
      revision: 2,
      operation: "composition-unsupported",
      message: "Composition simulation is not supported in the browser simulator.",
    });
    expect(state.current.build).toEqual({
      status: "operation-failed",
      operation: "composition-unsupported",
      message: "Composition simulation is not supported in the browser simulator.",
    });
    expect(state.current.diagnostics).toEqual([]);
  });
});

describe("simulatorReducer source control", () => {
  it("allocates local and external revisions serially inside the reducer", () => {
    // given: a source-control session at revision zero
    let state = createInitialSimulatorState<
      { id: string },
      { id: string },
      string,
      string
    >("initial", "session-a");

    // when: a local edit wins before an external command based on revision zero
    state = reduce(state, { type: "source-edited", source: "local" });
    const localRevision = state.current.revision;
    state = reduce(state, {
      type: "external-source-replaced",
      commandId: "command-stale",
      expectedSessionId: "session-a",
      expectedRevision: 0,
      source: "external stale",
    });

    // then: the stale command conflicts instead of reusing revision one
    expect(localRevision).toBe(1);
    expect(state.current).toMatchObject({ revision: 1, source: "local" });
    expect(state.sourceControl.completion).toEqual({
      commandId: "command-stale",
      status: "conflict",
    });

    // when: the conflict is acknowledged, then an external edit and local edit follow
    state = reduce(state, {
      type: "source-control-completion-acknowledged",
      commandId: "command-stale",
    });
    state = reduce(state, {
      type: "external-source-replaced",
      commandId: "command-current",
      expectedSessionId: "session-a",
      expectedRevision: 1,
      source: "external current",
    });
    const externalRevision = state.current.revision;
    state = reduce(state, { type: "source-edited", source: "local again" });

    // then: each accepted edit receives a distinct next revision
    // and: the unreported external outcome is superseded by the later local source
    expect(externalRevision).toBe(2);
    expect(state.current).toMatchObject({ revision: 3, source: "local again" });
    expect(state.sourceControl.completion).toEqual({
      commandId: "command-current",
      status: "superseded",
    });
  });

  it("applies exact external text through the ordinary edit transition", () => {
    // given: a ready retained snapshot for the current source-control session
    let state = createInitialSimulatorState<
      { id: string },
      { id: string },
      string,
      string
    >("before", "session-a");
    state = reduce(state, { type: "compile-started", revision: 0 });
    state = reduce(state, { type: "install-resolved", revision: 0, installation });
    const exactSource = "net Exact {\r\n\t// 🦉 untouched  \r\n}\r\n";

    // when: a matching replacement command supplies byte-for-byte source text
    state = reduce(state, {
      type: "external-source-replaced",
      commandId: "command-exact",
      expectedSessionId: "session-a",
      expectedRevision: 0,
      source: exactSource,
    });

    // then: the new revision is idle, the old snapshot is stale, and completion is pending
    expect(state.current).toEqual({
      revision: 1,
      source: exactSource,
      build: { status: "idle" },
      diagnostics: [],
    });
    expect(state.retained?.revision).toBe(0);
    expect(state.sourceControl.completion).toEqual({
      commandId: "command-exact",
      status: "applied",
    });
  });

  it("reports unchanged and conflict outcomes without allocating revisions", () => {
    // given: source text and a source-control session at revision zero
    const initial = createInitialSimulatorState<
      { id: string },
      { id: string },
      string,
      string
    >("exact source\n", "session-a");

    // when: a matching command replaces the source with identical text
    const unchanged = reduce(initial, {
      type: "external-source-replaced",
      commandId: "command-same",
      expectedSessionId: "session-a",
      expectedRevision: 0,
      source: "exact source\n",
    });

    // then: the source revision is unchanged and the command is reportable
    expect(unchanged.current).toBe(initial.current);
    expect(unchanged.sourceControl.completion).toEqual({
      commandId: "command-same",
      status: "unchanged",
    });

    // when: commands target a stale revision or a different page session
    const staleRevision = reduce(initial, {
      type: "external-source-replaced",
      commandId: "command-old",
      expectedSessionId: "session-a",
      expectedRevision: 1,
      source: "replacement",
    });
    const staleSession = reduce(initial, {
      type: "external-source-replaced",
      commandId: "command-other-session",
      expectedSessionId: "session-b",
      expectedRevision: 0,
      source: "replacement",
    });

    // then: both commands conflict without changing source or revision
    expect(staleRevision.current).toBe(initial.current);
    expect(staleRevision.sourceControl.completion?.status).toBe("conflict");
    expect(staleSession.current).toBe(initial.current);
    expect(staleSession.sourceControl.completion?.status).toBe("conflict");
  });

  it("clears only the acknowledged command completion", () => {
    // given: one completed external command
    let state = createInitialSimulatorState<
      { id: string },
      { id: string },
      string,
      string
    >("source", "session-a");
    state = reduce(state, {
      type: "external-source-replaced",
      commandId: "command-a",
      expectedSessionId: "session-a",
      expectedRevision: 0,
      source: "source",
    });

    // when: an unrelated acknowledgement arrives
    const unrelated = reduce(state, {
      type: "source-control-completion-acknowledged",
      commandId: "command-b",
    });

    // then: the pending completion remains unchanged
    expect(unrelated).toBe(state);

    // when: the matching acknowledgement arrives
    state = reduce(state, {
      type: "source-control-completion-acknowledged",
      commandId: "command-a",
    });

    // then: the completion is cleared without changing the source revision
    expect(state.sourceControl.completion).toBeNull();
    expect(state.current).toBe(unrelated.current);
  });
});

describe("simulatorReducer session transitions", () => {
  it("replaces only geometry and view for an in-app view choice", () => {
    let state = installedState();
    state = reduce(state, {
      type: "fire-completed",
      revision: 1,
      expectedCursor: 0,
      marking: "after",
      firing: "fire-a",
      enabledTransitions: ["after-enabled"],
    });
    state = reduce(state, {
      type: "viewport-changed",
      revision: 1,
      viewport: { x: 9, y: 4, zoom: 1.25 },
    });
    state = reduce(state, {
      type: "details-targeted",
      revision: 1,
      target: { kind: "transition", id: "t" },
    });
    const interaction = state.interaction;
    const history = state.retained?.history;
    state = reduce(state, {
      type: "view-requested",
      revision: 1,
      selectedView: "wide",
      generation: 1,
    });
    state = reduce(state, {
      type: "view-installed",
      revision: 1,
      selectedView: "wide",
      generation: 1,
      geometry: { id: "geometry-wide" },
      warnings: [],
    });
    expect(state.retained).toMatchObject({
      selectedView: "wide",
      geometry: { id: "geometry-wide" },
      marking: "after",
    });
    expect(state.retained?.history).toBe(history);
    expect(state.retained?.net).toBe(installation.net);
    expect(state.interaction).toBe(interaction);
  });

  it("makes same-revision view selection latest-request-wins", () => {
    let state = installedState();
    state = reduce(state, {
      type: "fire-completed",
      revision: 1,
      expectedCursor: 0,
      marking: "after",
      firing: "fire-a",
      enabledTransitions: ["after-enabled"],
    });
    const net = state.retained?.net;
    const history = state.retained?.history;

    state = reduce(state, {
      type: "view-requested",
      revision: 1,
      selectedView: "wide",
      generation: 1,
    });
    state = reduce(state, {
      type: "view-requested",
      revision: 1,
      selectedView: "default",
      generation: 2,
    });
    expect(state.viewSelection).toEqual({
      generation: 2,
      pendingName: "default",
      failure: null,
    });

    const beforeOldCompletion = state;
    state = reduce(state, {
      type: "view-installed",
      revision: 1,
      selectedView: "wide",
      generation: 1,
      geometry: { id: "obsolete-wide" },
      warnings: [],
    });
    expect(state).toBe(beforeOldCompletion);

    const beforeUnknownRequest = state;
    state = reduce(state, {
      type: "view-requested",
      revision: 1,
      selectedView: "missing",
      generation: 3,
    });
    expect(state).toBe(beforeUnknownRequest);

    state = reduce(state, {
      type: "view-installed",
      revision: 1,
      selectedView: "default",
      generation: 2,
      geometry: { id: "latest-default" },
      warnings: [],
    });
    expect(state.retained?.selectedView).toBe("default");
    expect(state.retained?.geometry).toEqual({ id: "latest-default" });
    expect(state.retained?.net).toBe(net);
    expect(state.retained?.marking).toBe("after");
    expect(state.retained?.history).toBe(history);
    expect(state.viewSelection).toEqual({
      generation: 2,
      pendingName: null,
      failure: null,
    });

    const beforeUnknownCompletion = state;
    state = reduce(state, {
      type: "view-installed",
      revision: 1,
      selectedView: "missing",
      generation: 2,
      geometry: { id: "unknown" },
      warnings: [],
    });
    expect(state).toBe(beforeUnknownCompletion);
  });

  it("clears only the matching failed view request and keeps retained geometry", () => {
    let state = installedState();
    state = reduce(state, {
      type: "view-requested",
      revision: 1,
      selectedView: "wide",
      generation: 1,
    });
    const geometry = state.retained?.geometry;
    state = reduce(state, {
      type: "view-rejected",
      revision: 1,
      selectedView: "wide",
      generation: 1,
      message: "View wide failed to load; previous geometry remains in use.",
    });

    expect(state.viewSelection).toEqual({
      generation: 1,
      pendingName: null,
      failure: {
        selectedView: "wide",
        message: "View wide failed to load; previous geometry remains in use.",
      },
    });
    expect(state.retained?.selectedView).toBe("default");
    expect(state.retained?.geometry).toBe(geometry);

    const afterCurrentRejection = state;
    state = reduce(state, {
      type: "view-rejected",
      revision: 1,
      selectedView: "wide",
      generation: 0,
      message: "obsolete failure",
    });
    expect(state).toBe(afterCurrentRejection);
  });

  it("increments view request generations only within the safe integer range", () => {
    expect(nextViewRequestGeneration(0)).toBe(1);
    expect(() => nextViewRequestGeneration(Number.MAX_SAFE_INTEGER))
      .toThrow("View request generation cannot be incremented safely");
  });

  it("rewinds, moves forward, and forks history without deriving firing semantics", () => {
    let state = installedState();
    state = reduce(state, {
      type: "fire-completed",
      revision: 1,
      expectedCursor: 0,
      marking: "one",
      firing: "a",
      enabledTransitions: ["one-enabled"],
    });
    state = reduce(state, {
      type: "fire-completed",
      revision: 1,
      expectedCursor: 1,
      marking: "two",
      firing: "b",
      enabledTransitions: ["two-enabled"],
    });
    state = reduce(state, {
      type: "history-moved",
      revision: 1,
      cursor: 1,
    });
    expect(state.retained?.marking).toBe("one");
    expect(state.retained?.enabledTransitions).toEqual(["one-enabled"]);
    expect(state.retained?.history.snapshots).toHaveLength(3);

    state = reduce(state, {
      type: "history-moved",
      revision: 1,
      cursor: 2,
    });
    expect(state.retained?.marking).toBe("two");
    expect(state.retained?.enabledTransitions).toEqual(["two-enabled"]);

    state = reduce(state, {
      type: "history-moved",
      revision: 1,
      cursor: 1,
    });
    state = reduce(state, {
      type: "fire-completed",
      revision: 1,
      expectedCursor: 1,
      marking: "forked",
      firing: "c",
      enabledTransitions: ["fork-enabled"],
    });
    expect(state.retained?.history).toEqual({
      cursor: 2,
      snapshots: [
        { marking: "root", enabledTransitions: ["t"], firing: null },
        { marking: "one", enabledTransitions: ["one-enabled"], firing: "a" },
        { marking: "forked", enabledTransitions: ["fork-enabled"], firing: "c" },
      ],
    });
    expect(state.retained?.marking).toBe("forked");
  });

  it("creates a new root when selecting or resetting a marking", () => {
    let state = installedState();
    state = reduce(state, {
      type: "marking-selected",
      revision: 1,
      selectedMarking: "ready",
      marking: "named-root",
      enabledTransitions: ["named-enabled"],
    });
    expect(state.retained?.history).toEqual({
      cursor: 0,
      snapshots: [{
        marking: "named-root",
        enabledTransitions: ["named-enabled"],
        firing: null,
      }],
    });

    state = reduce(state, {
      type: "fire-completed",
      revision: 1,
      expectedCursor: 0,
      marking: "after-named",
      firing: "named-fire",
      enabledTransitions: ["after-named-enabled"],
    });
    state = reduce(state, { type: "marking-reset", revision: 1 });
    expect(state.retained?.marking).toBe("named-root");
    expect(state.retained?.history).toEqual({
      cursor: 0,
      snapshots: [{
        marking: "named-root",
        enabledTransitions: ["named-enabled"],
        firing: null,
      }],
    });
  });
});
