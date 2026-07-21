import { parseNet } from "@velocitron/core";
import { describe, expect, it } from "vitest";

import {
  arcGeometryId as browserArcGeometryId,
} from "../../src/browser/layout/client.js";

import {
  PINNED_GRAPHVIZ_VERSION,
  LayoutOperationError,
  LayoutService,
  arcGeometryId as serverArcGeometryId,
  createLayoutPlan,
  executeGraphviz,
  generateDot,
  normalizeGraphvizOutput,
  parseLayoutRequest,
  verifyGraphvizReady,
  type LayoutDirection,
  type NormalizedGeometry,
} from "../../src/server/layout.js";

const SIMPLE_NET = {
  name: "layout test",
  places: [
    { name: "waiting", accepts: ["token"] },
    { name: "done", accepts: ["token"] },
  ],
  transitions: [{ name: "advance" }],
  arcs: [
    {
      from: { place: "waiting" },
      to: { transition: "advance" },
      consume: { type: "token" },
    },
    {
      from: { transition: "advance" },
      to: { place: "done" },
      produce: { type: "token", destination: "done" },
    },
  ],
};

function request(direction: LayoutDirection = "TB"): unknown {
  return {
    requestId: "layout-17",
    revision: 17,
    direction,
    net: SIMPLE_NET,
  };
}

function expectGeometryIsFiniteAndBounded(geometry: NormalizedGeometry): void {
  expect(Number.isFinite(geometry.canvas.width)).toBe(true);
  expect(Number.isFinite(geometry.canvas.height)).toBe(true);
  expect(geometry.canvas.width).toBeGreaterThan(32);
  expect(geometry.canvas.height).toBeGreaterThan(32);
  for (const node of geometry.nodes) {
    for (const value of [
      node.center.x,
      node.center.y,
      node.size.width,
      node.size.height,
    ]) {
      expect(Number.isFinite(value)).toBe(true);
      expect(value * 1_000).toBeCloseTo(Math.round(value * 1_000), 8);
    }
    expect(node.center.x - node.size.width / 2).toBeGreaterThanOrEqual(-0.001);
    expect(node.center.x + node.size.width / 2).toBeLessThanOrEqual(
      geometry.canvas.width + 0.001,
    );
    expect(node.center.y - node.size.height / 2).toBeGreaterThanOrEqual(-0.001);
    expect(node.center.y + node.size.height / 2).toBeLessThanOrEqual(
      geometry.canvas.height + 0.001,
    );
  }
  for (const arc of geometry.arcs) {
    expect(arc.points.length).toBeGreaterThanOrEqual(2);
    for (const point of arc.points) {
      expect(Number.isFinite(point.x)).toBe(true);
      expect(Number.isFinite(point.y)).toBe(true);
      expect(point.x).toBeGreaterThanOrEqual(0);
      expect(point.x).toBeLessThanOrEqual(geometry.canvas.width);
      expect(point.y).toBeGreaterThanOrEqual(0);
      expect(point.y).toBeLessThanOrEqual(geometry.canvas.height);
    }
  }
}

function expectLayoutError(action: () => unknown, kind: LayoutOperationError["kind"]): void {
  expect(action).toThrowError(
    expect.objectContaining<Partial<LayoutOperationError>>({ kind }),
  );
}

describe("layout request boundary", () => {
  it("accepts only the closed request shape and canonical directions", () => {
    expect(parseLayoutRequest(request("TB")).direction).toBe("TB");
    expect(parseLayoutRequest(request("LR")).direction).toBe("LR");
    expect(parseLayoutRequest(request("BT")).direction).toBe("BT");
    expect(parseLayoutRequest(request("RL")).direction).toBe("RL");

    expectLayoutError(
      () => parseLayoutRequest({ ...(request() as object), dot: "digraph{}" }),
      "invalid-request",
    );
    expectLayoutError(
      () => parseLayoutRequest({ ...(request() as object), direction: "tb" }),
      "invalid-request",
    );
    expectLayoutError(
      () => parseLayoutRequest({ ...(request() as object), revision: 1.5 }),
      "invalid-request",
    );
  });

  it("revalidates semantic net constraints with parseNet", () => {
    const invalidNet = structuredClone(SIMPLE_NET);
    invalidNet.arcs[0]!.to = { transition: "missing" };
    expectLayoutError(
      () =>
        parseLayoutRequest({
          ...(request() as object),
          net: invalidNet,
        }),
      "invalid-net",
    );
  });

  it("rejects element limits after semantic validation", () => {
    const places = Array.from({ length: 501 }, (_, index) => ({
      name: `p-${index}`,
      accepts: ["token"],
    }));
    expectLayoutError(
      () =>
        parseLayoutRequest({
          ...(request() as object),
          net: {
            name: "too large",
            places,
            transitions: [],
            arcs: [],
          },
        }),
      "layout-limit",
    );
  });
});

function handledNet(reordered: boolean) {
  const arcs = reordered
    ? [SIMPLE_NET.arcs[1], SIMPLE_NET.arcs[0]]
    : SIMPLE_NET.arcs;
  return parseNet({
    ...SIMPLE_NET,
    arcs,
    annotations: {
      "petrinet.dsl/v1": {
        arcHandles: {
          input: {
            index: reordered ? 1 : 0,
            fingerprint: {
              from: { place: "waiting" },
              to: { transition: "advance" },
              type: "token",
              mode: "consume",
            },
          },
          output: {
            index: reordered ? 0 : 1,
            fingerprint: {
              from: { transition: "advance" },
              to: { place: "done" },
              type: "token",
              mode: "produce",
            },
          },
        },
        markings: {},
        views: {},
        extensions: {},
      },
    },
  });
}

describe("stable semantic layout identities", () => {
  it("keeps handled arc IDs stable across core arc reorderings and byte-identical between client and server", () => {
    const original = handledNet(false);
    const reordered = handledNet(true);

    expect(browserArcGeometryId(original, 0)).toBe(serverArcGeometryId(original, 0));
    expect(browserArcGeometryId(original, 1)).toBe(serverArcGeometryId(original, 1));
    expect(browserArcGeometryId(original, 0)).toBe(browserArcGeometryId(reordered, 1));
    expect(browserArcGeometryId(original, 1)).toBe(browserArcGeometryId(reordered, 0));
  });

  it("ignores a handle whose stored endpoint fingerprint is stale", () => {
    const net = Object.freeze({
      ...parseNet(SIMPLE_NET),
      annotations: Object.freeze({
        "petrinet.dsl/v1": Object.freeze({
          arcHandles: Object.freeze({
            input: Object.freeze({
              index: 0,
              fingerprint: Object.freeze({
                from: Object.freeze({ place: "other" }),
                to: Object.freeze({ transition: "advance" }),
                type: "token",
                mode: "consume",
              }),
            }),
          }),
        }),
      }),
    });

    expect(browserArcGeometryId(net, 0)).toBe(serverArcGeometryId(net, 0));
    expect(browserArcGeometryId(net, 0)).toMatch(/^arc:i:0:/u);
  });
});

describe("real Graphviz layout", () => {
  it("verifies the pinned Graphviz version and one-node startup layout", async () => {
    expect(PINNED_GRAPHVIZ_VERSION).toBe("15.1.0");
    await expect(verifyGraphvizReady()).resolves.toBeUndefined();
  });

  it("rejects malformed renderer output from an injected process seam", async () => {
    const service = new LayoutService({
      execute: async () => "not Graphviz JSON",
    });

    await expect(service.layout(request())).rejects.toEqual(
      expect.objectContaining<Partial<LayoutOperationError>>({
        kind: "layout-failed",
      }),
    );
  });

  it("lays out a real standalone net into finite padded CSS-pixel geometry", async () => {
    const response = await new LayoutService().layout(request());

    expect(response).toMatchObject({ ok: true, requestId: "layout-17", revision: 17 });
    expect(response.geometry.nodes).toHaveLength(3);
    expect(response.geometry.arcs).toHaveLength(2);
    expectGeometryIsFiniteAndBounded(response.geometry);
  });

  it("reserves the authored-view minimum height for each node kind", async () => {
    const plan = createLayoutPlan(parseNet(SIMPLE_NET), "TB");
    const dot = generateDot(plan);
    const geometry = normalizeGraphvizOutput(await executeGraphviz(dot), plan);

    expect(dot).toContain("fixedsize=false");
    for (const [index, node] of plan.nodes.entries()) {
      const expectedHeight = node.kind === "place" ? 64 : 72;
      const declaration = dot
        .split("\n")
        .find((line) => line.startsWith(`  ${JSON.stringify(node.dotName)} [`));
      expect(declaration).toContain(`height=${expectedHeight / 96}`);
      expect(geometry.nodes[index]!.size.height).toBeGreaterThanOrEqual(expectedHeight);
    }
  });

  it("sizes nodes for accepts and handler annotation lines in DOT labels", () => {
    // given: a net with declared colored accepts and one authored transition handler
    const net = parseNet({
      ...SIMPLE_NET,
      places: [
        { name: "waiting", accepts: ["Job", "token"] },
        { name: "done", accepts: ["token"] },
      ],
      transitions: [{ name: "advance", handler: "advance@work" }],
    });

    // when
    const plan = createLayoutPlan(net, "TB");

    // then: colored accepts keep an annotation line so Graphviz reserves its
    // space, with the generic token color omitted from the row
    expect(plan.nodes[0]?.label).toBe("waiting\n⟨Job⟩");
    // and: a place accepting only the generic token color drops the line
    expect(plan.nodes[1]?.label).toBe("done");
    // and: the transition label carries the authored handler as a call
    expect(plan.nodes[2]?.label).toBe("advance\nadvance@work()");
    // and: a handlerless transition label stays the bare name
    const handlerless = createLayoutPlan(parseNet(SIMPLE_NET), "TB");
    expect(handlerless.nodes[2]?.label).toBe("advance");
  });

  it("omits the generic token color from arc labels but keeps modes and weights", () => {
    // given: generic-token arcs in every mode plus a colored weighted consume
    const net = parseNet({
      name: "generic arc labels",
      places: [
        { name: "waiting", accepts: ["Job", "token"] },
        { name: "done", accepts: ["token"] },
      ],
      transitions: [{ name: "advance" }],
      arcs: [
        {
          from: { place: "waiting" },
          to: { transition: "advance" },
          consume: { type: "token" },
        },
        {
          from: { place: "waiting" },
          to: { transition: "advance" },
          consume: { type: "token", mode: "read" },
        },
        {
          from: { place: "waiting" },
          to: { transition: "advance" },
          consume: { type: "token", mode: "inhibit" },
        },
        {
          from: { place: "waiting" },
          to: { transition: "advance" },
          consume: { type: "token", weight: 2 },
        },
        {
          from: { place: "waiting" },
          to: { transition: "advance" },
          consume: { type: "Job", weight: 2 },
        },
        {
          from: { transition: "advance" },
          to: { place: "done" },
          produce: { type: "token", destination: "done" },
        },
      ],
    });

    // when
    const plan = createLayoutPlan(net, "TB");

    // then: generic consume/produce labels vanish, read/inhibit keep their
    // mode word, and weights survive the omission
    expect(plan.arcs.map((arc) => arc.label)).toEqual([
      "",
      "read",
      "inhibit",
      "× 2",
      "Job × 2",
      "",
    ]);
  });

  it("honors all four canonical directions", async () => {
    const service = new LayoutService();
    const results = new Map<LayoutDirection, NormalizedGeometry>();
    for (const direction of ["TB", "LR", "BT", "RL"] as const) {
      results.set(direction, (await service.layout(request(direction))).geometry);
    }
    const centers = (direction: LayoutDirection) =>
      results.get(direction)!.nodes.map((node) => node.center);

    expect(centers("TB")[0]!.y).toBeLessThan(centers("TB")[2]!.y);
    expect(centers("BT")[0]!.y).toBeGreaterThan(centers("BT")[2]!.y);
    expect(centers("LR")[0]!.x).toBeLessThan(centers("LR")[2]!.x);
    expect(centers("RL")[0]!.x).toBeGreaterThan(centers("RL")[2]!.x);
  });

  it("escapes hostile semantic text while retaining stable opaque identities", async () => {
    const hostileName = 'waiting\n"]; URL="file:///private/secret"; //';
    const hostileType = 'token\n" href="file:///etc/passwd';
    const hostileNet = {
      name: "hostile labels",
      places: [
        { name: hostileName, accepts: [hostileType] },
        { name: "done", accepts: ["token"] },
      ],
      transitions: [{ name: "advance\\N" }],
      arcs: [
        {
          from: { place: hostileName },
          to: { transition: "advance\\N" },
          consume: { type: hostileType },
        },
      ],
    };
    const first = await new LayoutService().layout({
      ...(request("TB") as object),
      net: hostileNet,
    });
    const second = await new LayoutService().layout({
      ...(request("LR") as object),
      net: hostileNet,
    });

    expect(first.geometry.nodes.map(({ id }) => id)).toEqual(
      second.geometry.nodes.map(({ id }) => id),
    );
    expect(first.geometry.arcs.map(({ id }) => id)).toEqual(
      second.geometry.arcs.map(({ id }) => id),
    );
    expectGeometryIsFiniteAndBounded(first.geometry);
  });

  it("normalizes renderer output in semantic order rather than renderer order", async () => {
    const plan = createLayoutPlan(parseNet(SIMPLE_NET), "TB");
    const output = await executeGraphviz(generateDot(plan));
    const reordered = JSON.parse(output) as {
      objects: unknown[];
      edges: unknown[];
    };
    reordered.objects.reverse();
    reordered.edges.reverse();

    const geometry = normalizeGraphvizOutput(JSON.stringify(reordered), plan);
    expect(geometry.nodes.map(({ id }) => id)).toEqual(plan.nodes.map(({ id }) => id));
    expect(geometry.arcs.map(({ id }) => id)).toEqual(plan.arcs.map(({ id }) => id));
  });
});

interface MutableRendererOutput {
  bb: string;
  objects: Array<Record<string, unknown>>;
  edges: Array<Record<string, unknown>>;
}

type RendererMutation = (value: MutableRendererOutput) => unknown;

const RENDERER_MUTATIONS: ReadonlyArray<readonly [string, RendererMutation]> = [
  ["missing node", (value) => value.objects.pop()],
  [
    "duplicate node",
    (value) => {
      value.objects[1]!.id = value.objects[0]!.id;
    },
  ],
  ["unknown node", (value) => (value.objects[0]!.id = "place:unknown")],
  ["mismatched node", (value) => (value.objects[0]!.name = "n999")],
  [
    "mismatched edge",
    (value) => {
      const edge = value.edges[0]!;
      [edge.tail, edge.head] = [edge.head, edge.tail];
    },
  ],
  ["non-finite node", (value) => (value.objects[0]!.pos = "NaN,10")],
  [
    "non-finite route",
    (value) => (value.edges[0]!.pos = "e,1,2 NaN,4"),
  ],
  [
    "excessive points in one route",
    (value) => {
      value.edges[0]!.pos = Array.from({ length: 10_001 }, () => "1,1").join(" ");
    },
  ],
  ["oversized canvas", (value) => (value.bb = "0,0,30000,10")],
];

describe("atomic Graphviz geometry validation", () => {
  it.each(RENDERER_MUTATIONS)(
    "rejects %s without returning partial geometry",
    async (_name, mutate) => {
    const plan = createLayoutPlan(parseNet(SIMPLE_NET), "TB");
    const decoded = JSON.parse(await executeGraphviz(generateDot(plan)));
    mutate(decoded);

    expectLayoutError(
      () => normalizeGraphvizOutput(JSON.stringify(decoded), plan),
      "layout-failed",
    );
  });

  it("clamps tolerated raw Graphviz drift before returning strict canvas geometry", async () => {
    const plan = createLayoutPlan(parseNet(SIMPLE_NET), "TB");
    const decoded = JSON.parse(await executeGraphviz(generateDot(plan))) as MutableRendererOutput;
    const [minimumX, , , maximumY] = decoded.bb.split(",").map(Number);
    const object = decoded.objects[0]!;
    const width = Number(object.width) * 96;
    const originalY = String(object.pos).split(",")[1]!;
    const slightlyOutsideNodeX = minimumX! + (width / 2 - 0.005 - 16) / (96 / 72);
    object.pos = `${slightlyOutsideNodeX},${originalY}`;
    const slightlyOutsideRouteX = minimumX! + (-0.005 - 16) / (96 / 72);
    decoded.edges[0]!.pos =
      `${slightlyOutsideRouteX},${maximumY} ${slightlyOutsideRouteX},${maximumY}`;

    const geometry = normalizeGraphvizOutput(JSON.stringify(decoded), plan);
    const node = geometry.nodes[0]!;
    expect(node.center.x - node.size.width / 2).toBeGreaterThanOrEqual(0);
    expect(geometry.arcs[0]!.points).toEqual([
      { x: 0, y: 16 },
      { x: 0, y: 16 },
    ]);
  });

  it("rejects excessive total route points even when every route is individually bounded", async () => {
    const parallelNet = parseNet({
      ...SIMPLE_NET,
      arcs: Array.from({ length: 4 }, () => SIMPLE_NET.arcs[0]!),
    });
    const plan = createLayoutPlan(parallelNet, "TB");
    const decoded = JSON.parse(await executeGraphviz(generateDot(plan))) as MutableRendererOutput;
    for (const edge of decoded.edges) {
      edge.pos = Array.from({ length: 8_193 }, () => "1,1").join(" ");
    }

    expectLayoutError(
      () => normalizeGraphvizOutput(JSON.stringify(decoded), plan),
      "layout-failed",
    );
  });
});
