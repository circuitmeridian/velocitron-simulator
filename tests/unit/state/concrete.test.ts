import { compilePetrinetText } from "@velocitron/core";
import type { FiringRecord, Marking, Net } from "@velocitron/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  arcGeometryId,
  BrowserLayoutClient,
  nodeGeometryId,
  type LayoutGeometry,
} from "../../../src/browser/layout/client.js";
import { createBrowserSimulatorEffects } from "../../../src/browser/state/concrete.js";
import type { SimulatorAction } from "../../../src/browser/state/types.js";

const COMPLETE_VIEW_SOURCE = `net flow
(input) -> [go] -> (output)
marking initial (input) <- 1
view alpha position (input) at {"x": 20, "y": 40}
view alpha position [go] at {"x": 160, "y": 40}
view alpha position (output) at {"x": 300, "y": 40}
`;
const INCOMPLETE_VIEW_SOURCE = `net flow
(input) -> [go] -> (output)
marking initial (input) <- 1
view alpha position (input) at {"x": 20, "y": 40}
`;

type Action = SimulatorAction<Net, LayoutGeometry, Marking, FiringRecord>;

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}


function successfulLayoutResponse(init?: RequestInit): Response {
  const request = JSON.parse(String(init?.body)) as {
    requestId: string;
    revision: number;
    net: Net;
  };
  const nodes = [
    ...request.net.places.map((place, index) => ({
      id: nodeGeometryId("place", place.name),
      center: { x: 40 + index * 100, y: 40 },
      size: { width: 80, height: 50 },
    })),
    ...request.net.transitions.map((transition, index) => ({
      id: nodeGeometryId("transition", transition.name),
      center: { x: 140 + index * 100, y: 40 },
      size: { width: 30, height: 60 },
    })),
  ];
  return new Response(JSON.stringify({
    ok: true,
    requestId: request.requestId,
    revision: request.revision,
    geometry: {
      canvas: { width: 400, height: 200 },
      nodes,
      arcs: request.net.arcs.map((_, index) => ({
        id: arcGeometryId(request.net, index),
        points: [{ x: 40, y: 40 }, { x: 140, y: 40 }],
      })),
    },
  }), { status: 200, headers: { "content-type": "application/json" } });
}

function successfulLayoutFetch() {
  return vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
    successfulLayoutResponse(init));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("concrete simulator revision effects", () => {
  it("debounces compilation and aborts a superseded revision", async () => {
    vi.useFakeTimers();
    const fetchStub = successfulLayoutFetch();
    const effects = createBrowserSimulatorEffects({
      debounceMilliseconds: 25,
      layoutClient: new BrowserLayoutClient({ fetch: fetchStub as unknown as typeof fetch }),
    });
    const firstActions: Action[] = [];
    const secondActions: Action[] = [];
    const first = new AbortController();
    const second = new AbortController();
    const firstResolution = effects.resolveRevision({
      revision: 1,
      source: INCOMPLETE_VIEW_SOURCE,
      signal: first.signal,
      dispatch: (action) => firstActions.push(action),
    });
    first.abort();
    const secondResolution = effects.resolveRevision({
      revision: 2,
      source: COMPLETE_VIEW_SOURCE,
      signal: second.signal,
      dispatch: (action) => secondActions.push(action),
    });

    expect(firstActions).toEqual([]);
    expect(secondActions).toEqual([]);
    await vi.advanceTimersByTimeAsync(25);
    await Promise.all([firstResolution, secondResolution]);

    expect(firstActions).toEqual([]);
    expect(secondActions.map((action) => action.type)).toEqual([
      "compile-started",
      "geometry-requested",
      "install-resolved",
    ]);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("reports composition as an app-level unsupported operation", async () => {
    vi.useFakeTimers();
    const effects = createBrowserSimulatorEffects({ debounceMilliseconds: 0 });
    const actions: Action[] = [];
    const resolution = effects.resolveRevision({
      revision: 3,
      source: 'composition combo\nuse "child.petrinet" as child\n',
      signal: new AbortController().signal,
      dispatch: (action) => actions.push(action),
    });
    await vi.runAllTimersAsync();
    await resolution;

    expect(actions).toEqual([
      { type: "compile-started", revision: 3 },
      {
        type: "operation-failed",
        revision: 3,
        operation: "composition-unsupported",
        message: "Composition simulation is not supported in the browser simulator.",
      },
    ]);
  });

  it("runs canonical composition validation before reporting supported-shape composition as unsupported", async () => {
    vi.useFakeTimers();
    // Injected compile stub: the packaged `@velocitron/core` ESM namespace is
    // not configurable, so the seam is dependency injection, not vi.spyOn.
    const compile = vi.fn(compilePetrinetText);
    compile.mockReturnValue({
      documentKind: "composition",
      document: Object.freeze({
        nets: Object.freeze([]),
        wires: Object.freeze([]),
      }),
    });
    const effects = createBrowserSimulatorEffects({ compile, debounceMilliseconds: 0 });
    const actions: Action[] = [];
    const resolution = effects.resolveRevision({
      revision: 4,
      source: "composition empty\n",
      signal: new AbortController().signal,
      dispatch: (action) => actions.push(action),
    });
    await vi.runAllTimersAsync();
    await resolution;

    expect(actions).toEqual([
      { type: "compile-started", revision: 4 },
      {
        type: "operation-failed",
        revision: 4,
        operation: "compile-failed",
        message: "/nets: must NOT have fewer than 1 items",
      },
    ]);
  });

  it("resolves and installs a composition when a workspace reader and sourcePath are present", async () => {
    vi.useFakeTimers();
    const files: Record<string, string> = {
      "producer.petrinet": `net producer
(work) -task-> [produce] -task-> (out)
[produce] handler "produce_handler"
(out) port output task
`,
      "consumer.petrinet": `net consumer
(in) -task-> [consume] -task-> (done)
[consume] handler "consume_handler"
(in) port input task
`,
    };
    const effects = createBrowserSimulatorEffects({
      debounceMilliseconds: 0,
      layoutClient: new BrowserLayoutClient({
        fetch: successfulLayoutFetch() as unknown as typeof fetch,
      }),
      workspace: {
        readFile: async (path: string) => {
          const source = files[path];
          if (source === undefined) throw new Error(`no such file: ${path}`);
          return { source };
        },
      },
    });
    const actions: Action[] = [];
    const resolution = effects.resolveRevision({
      revision: 7,
      source: `composition combo
use "producer.petrinet" as prod
use "consumer.petrinet" as cons
wire prod.(out) -> cons.(in)
`,
      sourcePath: "combo.petrinet",
      signal: new AbortController().signal,
      dispatch: (action) => actions.push(action),
    });
    await vi.runAllTimersAsync();
    await resolution;

    expect(actions.map((action) => action.type)).toEqual([
      "compile-started",
      "geometry-requested",
      "install-resolved",
    ]);
    const installed = actions.find((action) => action.type === "install-resolved");
    const net = installed?.type === "install-resolved" ? installed.installation.net : undefined;
    expect(net?.places.map((place) => place.name)).toContain("prod.out");
  });

  it("reports a workspace composition ref-read failure as a compile-failed operation", async () => {
    vi.useFakeTimers();
    const effects = createBrowserSimulatorEffects({
      debounceMilliseconds: 0,
      workspace: {
        readFile: async (path: string) => {
          throw new Error(`no such file: ${path}`);
        },
      },
    });
    const actions: Action[] = [];
    const resolution = effects.resolveRevision({
      revision: 8,
      source: `composition combo
use "producer.petrinet" as prod
`,
      sourcePath: "combo.petrinet",
      signal: new AbortController().signal,
      dispatch: (action) => actions.push(action),
    });
    await vi.runAllTimersAsync();
    await resolution;

    expect(actions.map((action) => action.type)).toEqual([
      "compile-started",
      "operation-failed",
    ]);
    const failure = actions.find((action) => action.type === "operation-failed");
    expect(failure?.type === "operation-failed" && failure.operation).toBe("compile-failed");
    expect(failure?.type === "operation-failed" && failure.message).toContain(
      "producer.petrinet",
    );
  });

  it("still rejects a composition as unsupported when no workspace reader is present", async () => {
    vi.useFakeTimers();
    const effects = createBrowserSimulatorEffects({ debounceMilliseconds: 0 });
    const actions: Action[] = [];
    const resolution = effects.resolveRevision({
      revision: 9,
      source: `composition combo
use "producer.petrinet" as prod
`,
      sourcePath: "combo.petrinet",
      signal: new AbortController().signal,
      dispatch: (action) => actions.push(action),
    });
    await vi.runAllTimersAsync();
    await resolution;

    expect(actions).toEqual([
      { type: "compile-started", revision: 9 },
      {
        type: "operation-failed",
        revision: 9,
        operation: "composition-unsupported",
        message: "Composition simulation is not supported in the browser simulator.",
      },
    ]);
  });

  it("uses a complete authored view without layout and falls back wholly for an incomplete view", async () => {
    vi.useFakeTimers();
    const fetchStub = successfulLayoutFetch();
    const effects = createBrowserSimulatorEffects({
      debounceMilliseconds: 0,
      layoutClient: new BrowserLayoutClient({ fetch: fetchStub as unknown as typeof fetch }),
    });
    const completeActions: Action[] = [];
    const completeResolution = effects.resolveRevision({
      revision: 4,
      source: COMPLETE_VIEW_SOURCE,
      signal: new AbortController().signal,
      dispatch: (action) => completeActions.push(action),
    });
    await vi.runAllTimersAsync();
    await completeResolution;
    const complete = completeActions.find((action) => action.type === "install-resolved");
    expect(complete?.type === "install-resolved" && complete.installation.selectedView).toBe("alpha");
    expect(complete?.type === "install-resolved" && complete.installation.geometry.nodes.map((node) => node.center)).toEqual([
      { x: 64, y: 52 },
      { x: 344, y: 52 },
      { x: 204, y: 52 },
    ]);
    expect(fetchStub).not.toHaveBeenCalled();

    const fallbackActions: Action[] = [];
    const fallbackResolution = effects.resolveRevision({
      revision: 5,
      source: INCOMPLETE_VIEW_SOURCE,
      signal: new AbortController().signal,
      dispatch: (action) => fallbackActions.push(action),
    });
    await vi.runAllTimersAsync();
    await fallbackResolution;
    const fallback = fallbackActions.find((action) => action.type === "install-resolved");
    expect(fetchStub).toHaveBeenCalledOnce();
    expect(fallback?.type === "install-resolved" && fallback.installation.geometry.nodes.map((node) => node.center)).toEqual([
      { x: 40, y: 40 },
      { x: 140, y: 40 },
      { x: 140, y: 40 },
    ]);
    expect(fallback?.type === "install-resolved" && fallback.installation.warnings).toContainEqual({
      kind: "layout-fallback",
      message: expect.stringContaining("whole-net automatic layout"),
    });
  });

  it("labels only a nonempty initial marking as authored", async () => {
    vi.useFakeTimers();
    const effects = createBrowserSimulatorEffects({ debounceMilliseconds: 0 });
    const actions: Action[] = [];
    const resolution = effects.resolveRevision({
      revision: 6,
      source: COMPLETE_VIEW_SOURCE.replace("marking initial (input) <- 1\n", ""),
      signal: new AbortController().signal,
      dispatch: (action) => actions.push(action),
    });
    await vi.runAllTimersAsync();
    await resolution;

    const installed = actions.find((action) => action.type === "install-resolved");
    expect(installed?.type === "install-resolved" && installed.installation.availableMarkings[0])
      .toEqual({ name: "initial", origin: "empty-initial" });
  });

  it("does not let an aborted same-revision resolver delete the latest session", async () => {
    vi.useFakeTimers();
    const firstFetch = deferred<Response>();
    let firstRequest: RequestInit | undefined;
    const fetchStub = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      firstRequest = init;
      return firstFetch.promise;
    });
    const effects = createBrowserSimulatorEffects({
      debounceMilliseconds: 0,
      layoutClient: new BrowserLayoutClient({ fetch: fetchStub as unknown as typeof fetch }),
    });
    const firstActions: Action[] = [];
    const latestActions: Action[] = [];
    const firstController = new AbortController();
    const firstResolution = effects.resolveRevision({
      revision: 7,
      source: INCOMPLETE_VIEW_SOURCE,
      signal: firstController.signal,
      dispatch: (action) => firstActions.push(action),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchStub).toHaveBeenCalledOnce();

    const latestResolution = effects.resolveRevision({
      revision: 7,
      source: COMPLETE_VIEW_SOURCE,
      signal: new AbortController().signal,
      dispatch: (action) => latestActions.push(action),
    });
    await vi.advanceTimersByTimeAsync(0);
    await latestResolution;
    const installed = latestActions.find((action) => action.type === "install-resolved");
    expect(installed?.type).toBe("install-resolved");

    firstController.abort();
    firstFetch.resolve(successfulLayoutResponse(firstRequest));
    await firstResolution;
    expect(firstActions.map((action) => action.type)).toEqual([
      "compile-started",
      "geometry-requested",
    ]);
    expect(latestActions.map((action) => action.type)).toEqual([
      "compile-started",
      "geometry-requested",
      "install-resolved",
    ]);
    if (installed?.type !== "install-resolved") {
      throw new Error("Expected the latest same-revision resolver to install.");
    }
    expect(() => effects.enabledTransitions?.({
      revision: 7,
      marking: installed.installation.marking,
      attempt: 0,
    })).not.toThrow();
  });

  it("ignores a stale older-revision completion after pruning to a newer ready session", async () => {
    vi.useFakeTimers();
    const staleFetch = deferred<Response>();
    let staleRequest: RequestInit | undefined;
    const fetchStub = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      staleRequest = init;
      return staleFetch.promise;
    });
    const effects = createBrowserSimulatorEffects({
      debounceMilliseconds: 0,
      layoutClient: new BrowserLayoutClient({ fetch: fetchStub as unknown as typeof fetch }),
    });
    const staleActions: Action[] = [];
    const currentActions: Action[] = [];
    const staleResolution = effects.resolveRevision({
      revision: 8,
      source: INCOMPLETE_VIEW_SOURCE,
      signal: new AbortController().signal,
      dispatch: (action) => staleActions.push(action),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchStub).toHaveBeenCalledOnce();

    const currentResolution = effects.resolveRevision({
      revision: 9,
      source: COMPLETE_VIEW_SOURCE,
      signal: new AbortController().signal,
      dispatch: (action) => currentActions.push(action),
    });
    await vi.advanceTimersByTimeAsync(0);
    await currentResolution;
    const installed = currentActions.find((action) => action.type === "install-resolved");
    if (installed?.type !== "install-resolved") {
      throw new Error("Expected the newer revision to install.");
    }

    staleFetch.resolve(successfulLayoutResponse(staleRequest));
    await staleResolution;
    expect(staleActions.map((action) => action.type)).toEqual([
      "compile-started",
      "geometry-requested",
    ]);
    expect(() => effects.enabledTransitions?.({
      revision: 9,
      marking: installed.installation.marking,
      attempt: 0,
    })).not.toThrow();
  });

  it("enforces the exact strict UTF-8 source envelope as an app operation", async () => {
    vi.useFakeTimers();
    const fetchStub = successfulLayoutFetch();
    const effects = createBrowserSimulatorEffects({
      debounceMilliseconds: 0,
      layoutClient: new BrowserLayoutClient({ fetch: fetchStub as unknown as typeof fetch }),
    });
    const prefix = "net boundary\n";
    const exactSource = prefix + " ".repeat(262_144 - prefix.length);
    const exactActions: Action[] = [];
    const exactResolution = effects.resolveRevision({
      revision: 10,
      source: exactSource,
      signal: new AbortController().signal,
      dispatch: (action) => exactActions.push(action),
    });
    await vi.runAllTimersAsync();
    await exactResolution;
    expect(exactActions.at(-1)?.type).toBe("install-resolved");

    const oversizedActions: Action[] = [];
    const oversizedResolution = effects.resolveRevision({
      revision: 11,
      source: `${exactSource} `,
      signal: new AbortController().signal,
      dispatch: (action) => oversizedActions.push(action),
    });
    await vi.runAllTimersAsync();
    await oversizedResolution;
    expect(oversizedActions).toEqual([
      { type: "compile-started", revision: 11 },
      {
        type: "operation-failed",
        revision: 11,
        operation: "resource-limit",
        message: "Simulator source UTF-8 byte limit exceeded: at most 262144 bytes are supported; the source exceeds the limit at 262145 bytes. Reduce the source before compiling.",
      },
    ]);

    const invalidUtf8Actions: Action[] = [];
    const invalidUtf8Resolution = effects.resolveRevision({
      revision: 12,
      source: "net invalid\n\ud800",
      signal: new AbortController().signal,
      dispatch: (action) => invalidUtf8Actions.push(action),
    });
    await vi.runAllTimersAsync();
    await invalidUtf8Resolution;
    expect(invalidUtf8Actions.at(-1)).toEqual({
      type: "operation-failed",
      revision: 12,
      operation: "resource-limit",
      message: "Simulator source must be strict UTF-8: unpaired high surrogate at UTF-16 code-unit offset 12. Replace the unpaired surrogate before compiling.",
    });
    expect(fetchStub).toHaveBeenCalledOnce();
  });

  it("enforces topology caps before a complete authored view can bypass layout", async () => {
    vi.useFakeTimers();
    const fetchStub = successfulLayoutFetch();
    // Injected compile stub: the packaged `@velocitron/core` ESM namespace is
    // not configurable, so the seam is dependency injection, not vi.spyOn.
    const compile = vi.fn(compilePetrinetText);
    const effects = createBrowserSimulatorEffects({
      compile,
      debounceMilliseconds: 0,
      layoutClient: new BrowserLayoutClient({ fetch: fetchStub as unknown as typeof fetch }),
    });
    const placeNames = Array.from({ length: 501 }, (_, index) => `p${index}`);
    const completePlacePositions = Object.fromEntries(
      placeNames.map((name, index) => [
        `place:${name}`,
        { x: index * 2, y: 0 },
      ]),
    );
    compile.mockReturnValue({
      documentKind: "net",
      document: {
        name: "too_many_elements",
        places: placeNames.map((name) => ({ name, accepts: ["token"] })),
        transitions: [],
        arcs: [],
        initialMarking: {},
        annotations: {
          "petrinet.dsl/v1": {
            markings: {},
            views: {
              complete: {
                positions: completePlacePositions,
                routes: {},
              },
            },
          },
        },
      },
    });
    const elementActions: Action[] = [];
    const elementResolution = effects.resolveRevision({
      revision: 20,
      source: "net too_many_elements\n",
      signal: new AbortController().signal,
      dispatch: (action) => elementActions.push(action),
    });
    await vi.runAllTimersAsync();
    await elementResolution;
    expect(elementActions.at(-1)).toEqual({
      type: "operation-failed",
      revision: 20,
      operation: "resource-limit",
      message: "Simulator element limit exceeded: at most 500 total places and transitions are supported; the compiled net contains 501. Reduce the net before compiling.",
    });

    const consumeArc = {
      from: { place: "input" },
      to: { transition: "go" },
      consume: { type: "token" },
    };
    compile.mockReturnValue({
      documentKind: "net",
      document: {
        name: "too_many_arcs",
        places: [{ name: "input", accepts: ["token"] }],
        transitions: [{ name: "go" }],
        arcs: Array.from({ length: 2_001 }, () => consumeArc),
        initialMarking: {},
        annotations: {
          "petrinet.dsl/v1": {
            markings: {},
            views: {
              complete: {
                positions: {
                  "place:input": { x: 0, y: 0 },
                  "transition:go": { x: 100, y: 0 },
                },
                routes: {},
              },
            },
          },
        },
      },
    });
    const arcActions: Action[] = [];
    const arcResolution = effects.resolveRevision({
      revision: 21,
      source: "net too_many_arcs\n",
      signal: new AbortController().signal,
      dispatch: (action) => arcActions.push(action),
    });
    await vi.runAllTimersAsync();
    await arcResolution;
    expect(arcActions.at(-1)).toEqual({
      type: "operation-failed",
      revision: 21,
      operation: "resource-limit",
      message: "Simulator arc limit exceeded: at most 2000 arcs are supported; the compiled net contains 2001. Reduce the net before compiling.",
    });
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("rejects a mismatched layout response before installing it", async () => {
    const fetchStub = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      requestId: "stale-request",
      revision: 99,
      geometry: { canvas: { width: 1, height: 1 }, nodes: [], arcs: [] },
    }), { status: 200 }));
    const client = new BrowserLayoutClient({ fetch: fetchStub as unknown as typeof fetch });
    const net: Net = Object.freeze({
      name: "empty",
      places: Object.freeze([]),
      transitions: Object.freeze([]),
      arcs: Object.freeze([]),
    });
    await expect(client.request({
      revision: 1,
      net,
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ kind: "invalid-response" });
  });
});
