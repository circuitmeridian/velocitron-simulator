import { parseNet, type Net } from "@velocitron/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  arcGeometryId,
  BrowserLayoutClient,
  type LayoutGeometry,
  nodeGeometryId,
} from "../../../src/browser/layout/client.js";

const EMPTY_NET: Net = Object.freeze({
  name: "empty",
  places: Object.freeze([]),
  transitions: Object.freeze([]),
  arcs: Object.freeze([]),
});

const SIMPLE_NET = parseNet({
  name: "simple",
  places: [{ name: "p", accepts: ["token"] }],
  transitions: [{ name: "t" }],
  arcs: [{
    from: { place: "p" },
    to: { transition: "t" },
    consume: { type: "token" },
  }],
});

const PARALLEL_NET = parseNet({
  name: "parallel",
  places: [{ name: "p", accepts: ["token"] }],
  transitions: [{ name: "t" }],
  arcs: Array.from({ length: 4 }, () => ({
    from: { place: "p" },
    to: { transition: "t" },
    consume: { type: "token" },
  })),
});

function simpleGeometry(): LayoutGeometry {
  return {
    canvas: { width: 100, height: 100 },
    nodes: [
      {
        id: nodeGeometryId("place", "p"),
        center: { x: 20, y: 50 },
        size: { width: 20, height: 20 },
      },
      {
        id: nodeGeometryId("transition", "t"),
        center: { x: 80, y: 50 },
        size: { width: 20, height: 20 },
      },
    ],
    arcs: [{
      id: arcGeometryId(SIMPLE_NET, 0),
      points: [{ x: 20, y: 50 }, { x: 80, y: 50 }],
    }],
  };
}

function geometryWithRoutePoints(net: Net, pointsPerArc: number): LayoutGeometry {
  return {
    ...simpleGeometry(),
    arcs: net.arcs.map((_, index) => ({
      id: arcGeometryId(net, index),
      points: Array.from(
        { length: pointsPerArc },
        (_, pointIndex) => ({ x: pointIndex % 2 === 0 ? 20 : 80, y: 50 }),
      ),
    })),
  };
}

function successBody(init?: RequestInit, geometry?: LayoutGeometry): string {
  const request = JSON.parse(String(init?.body)) as {
    readonly requestId: string;
    readonly revision: number;
  };
  return JSON.stringify({
    ok: true,
    requestId: request.requestId,
    revision: request.revision,
    geometry: geometry ?? {
      canvas: { width: 1, height: 1 },
      nodes: [],
      arcs: [],
    } satisfies LayoutGeometry,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("BrowserLayoutClient bounded response reading", () => {
  it("preserves the browser receiver when using the default fetch", async () => {
    const receivers: unknown[] = [];
    vi.stubGlobal("fetch", function (
      this: unknown,
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) {
      receivers.push(this);
      return Promise.resolve(new Response(successBody(init), { status: 200 }));
    } as typeof fetch);
    const client = new BrowserLayoutClient();

    await client.request({
      revision: 1,
      net: EMPTY_NET,
      signal: new AbortController().signal,
    });

    expect(receivers).toEqual([globalThis]);
  });

  it("decodes a valid response delivered in tiny chunks", async () => {
    const fetchStub = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const bytes = new TextEncoder().encode(successBody(init));
      let offset = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset === bytes.byteLength) {
            controller.close();
            return;
          }
          controller.enqueue(bytes.subarray(offset, offset + 1));
          offset += 1;
        },
      });
      return new Response(stream, { status: 200 });
    });
    const client = new BrowserLayoutClient({
      fetch: fetchStub as unknown as typeof fetch,
    });

    await expect(client.request({
      revision: 7,
      net: EMPTY_NET,
      signal: new AbortController().signal,
    })).resolves.toEqual({
      canvas: { width: 1, height: 1 },
      nodes: [],
      arcs: [],
    });
  });

  it("rejects a zero-progress response chunk", async () => {
    const fetchStub = vi.fn(async () => new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(0));
          controller.close();
        },
      }),
      { status: 200 },
    ));
    const client = new BrowserLayoutClient({
      fetch: fetchStub as unknown as typeof fetch,
    });

    await expect(client.request({
      revision: 1,
      net: EMPTY_NET,
      signal: new AbortController().signal,
    })).rejects.toMatchObject({
      kind: "invalid-response",
      message: "Layout response stream made no progress.",
    });
  });

  it("caps the number of retained stream chunks", async () => {
    const fetchStub = vi.fn(async () => {
      let emitted = 0;
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (emitted === 8_193) {
            controller.close();
            return;
          }
          controller.enqueue(Uint8Array.of(32));
          emitted += 1;
        },
      }), { status: 200 });
    });
    const client = new BrowserLayoutClient({
      fetch: fetchStub as unknown as typeof fetch,
    });

    await expect(client.request({
      revision: 1,
      net: EMPTY_NET,
      signal: new AbortController().signal,
    })).rejects.toMatchObject({
      kind: "invalid-response",
      message: "Layout response stream contains too many chunks.",
    });
  });
});

describe("BrowserLayoutClient geometry trust boundary", () => {
  it.each([
    [
      "center outside the canvas",
      (geometry: LayoutGeometry): LayoutGeometry => ({
        ...geometry,
        nodes: geometry.nodes.map((node, index) =>
          index === 0 ? { ...node, center: { ...node.center, x: -0.011 } } : node
        ),
      }),
    ],
    [
      "node box outside the canvas",
      (geometry: LayoutGeometry): LayoutGeometry => ({
        ...geometry,
        nodes: geometry.nodes.map((node, index) =>
          index === 0 ? { ...node, center: { ...node.center, x: 9.989 } } : node
        ),
      }),
    ],
    [
      "arc endpoint outside the canvas",
      (geometry: LayoutGeometry): LayoutGeometry => ({
        ...geometry,
        arcs: geometry.arcs.map((arc, index) => index === 0
          ? {
              ...arc,
              points: arc.points.map((point, pointIndex) =>
                pointIndex === 1 ? { ...point, x: 100.011 } : point
              ),
            }
          : arc),
      }),
    ],
  ] as const)("rejects a %s", async (_name, mutate) => {
    const geometry = mutate(simpleGeometry());
    const client = new BrowserLayoutClient({
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) =>
        new Response(successBody(init, geometry), { status: 200 })) as typeof fetch,
    });

    await expect(client.request({
      revision: 1,
      net: SIMPLE_NET,
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ kind: "invalid-response" });
  });

  it("rejects a returned route point even 0.005 CSS pixels outside the declared canvas", async () => {
    const geometry = simpleGeometry();
    const outsideCanvas: LayoutGeometry = {
      ...geometry,
      arcs: [{
        ...geometry.arcs[0]!,
        points: [{ x: -0.005, y: 50 }, { x: 80, y: 50 }],
      }],
    };
    const client = new BrowserLayoutClient({
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) =>
        new Response(successBody(init, outsideCanvas), { status: 200 })) as typeof fetch,
    });

    await expect(client.request({
      revision: 1,
      net: SIMPLE_NET,
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ kind: "invalid-response" });
  });

  it.each([
    ["one route", SIMPLE_NET, 10_001],
    ["all routes", PARALLEL_NET, 8_193],
  ] as const)("rejects excessive points across %s", async (_name, net, pointsPerArc) => {
    const geometry = geometryWithRoutePoints(net, pointsPerArc);
    const client = new BrowserLayoutClient({
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) =>
        new Response(successBody(init, geometry), { status: 200 })) as typeof fetch,
    });

    await expect(client.request({
      revision: 1,
      net,
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ kind: "invalid-response" });
  });
});
