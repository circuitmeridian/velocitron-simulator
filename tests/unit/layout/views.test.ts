import { parseNet, type Net } from "@velocitron/core";
import { describe, expect, it } from "vitest";

import { projectCompleteAuthoredView } from "../../../src/browser/layout/views.js";

interface Point {
  readonly x: number;
  readonly y: number;
}

function authoredViewNet(
  place: Point,
  transition: Point,
  routePoints: readonly Point[] | null,
  fingerprintFrom = "p",
): Net {
  const document = {
    name: "authored",
    places: [{ name: "p", accepts: ["token"] }],
    transitions: [{ name: "t" }],
    arcs: [{
      from: { place: "p" },
      to: { transition: "t" },
      consume: { type: "token" },
    }],
    annotations: {
      "petrinet.dsl/v1": {
        arcHandles: {
          input: {
            index: 0,
            fingerprint: {
              from: { place: fingerprintFrom },
              to: { transition: "t" },
              type: "token",
              mode: "consume",
            },
          },
        },
        markings: {},
        views: {
          authored: {
            positions: {
              "place:p": place,
              "transition:t": transition,
            },
            routes: routePoints === null
              ? {}
              : {
                  input: {
                    style: "orthogonal",
                    points: routePoints,
                  },
                },
          },
        },
        extensions: {},
      },
    },
  };
  return fingerprintFrom === "p" ? parseNet(document) : document as unknown as Net;
}

function netWithRouteBudget(routeCount: number, pointsPerRoute: number): Net {
  const arcs = Array.from({ length: routeCount }, () => ({
    from: { place: "p" },
    to: { transition: "t" },
    consume: { type: "token", mode: "consume" as const, weight: 1 },
  }));
  const fingerprint = {
    from: { place: "p" },
    to: { transition: "t" },
    type: "token",
    mode: "consume",
  };
  const routeEntries = arcs.map((_, index) => [
    `arc-${index}`,
    {
      style: "orthogonal",
      points: Array.from({ length: pointsPerRoute }, () => ({ x: 0, y: 0 })),
    },
  ] as const);
  const document = {
    name: "route budget",
    places: [{ name: "p", accepts: ["token"] }],
    transitions: [{ name: "t" }],
    arcs,
    annotations: {
      "petrinet.dsl/v1": {
        arcHandles: Object.fromEntries(arcs.map((_, index) => [
          `arc-${index}`,
          { index, fingerprint },
        ])),
        markings: {},
        views: {
          authored: {
            positions: {
              "place:p": { x: 0, y: 0 },
              "transition:t": { x: 100, y: 0 },
            },
            routes: Object.fromEntries(routeEntries.slice(0, Math.ceil(routeCount / 2))),
          },
          secondary: {
            positions: {
              "place:p": { x: 0, y: 0 },
              "transition:t": { x: 100, y: 0 },
            },
            routes: Object.fromEntries(routeEntries.slice(Math.ceil(routeCount / 2))),
          },
        },
        extensions: {},
      },
    },
  };
  return document as unknown as Net;
}

describe("complete authored view projection", () => {
  it("includes route extents and gives every normalized source 16 CSS pixels of origin padding", () => {
    const geometry = projectCompleteAuthoredView(
      authoredViewNet({ x: -10, y: 0 }, { x: 100, y: 0 }, [{ x: -200, y: 0 }]),
      "authored",
    );

    expect(geometry).not.toBeNull();
    expect(geometry?.canvas).toEqual({ width: 348, height: 104 });
    expect(geometry?.nodes.map((node) => node.center)).toEqual([
      { x: 206, y: 52 },
      { x: 316, y: 52 },
    ]);
    expect(geometry?.arcs[0]?.points).toEqual([
      { x: 206, y: 52 },
      { x: 16, y: 52 },
      { x: 316, y: 52 },
    ]);
    expect(Math.min(
      ...(geometry?.nodes.map((node) => node.center.x - node.size.width / 2) ?? []),
      ...(geometry?.arcs.flatMap((arc) => arc.points.map((point) => point.x)) ?? []),
    )).toBe(16);
  });

  it("derives a deterministic horizontal-then-vertical path for a missing route", () => {
    const geometry = projectCompleteAuthoredView(
      authoredViewNet({ x: 0, y: 0 }, { x: 100, y: 100 }, null),
      "authored",
    );

    expect(geometry?.arcs[0]?.points).toEqual([
      { x: 64, y: 48 },
      { x: 164, y: 48 },
      { x: 164, y: 148 },
    ]);
  });

  it("omits the derived bend when missing-route endpoints are aligned", () => {
    const geometry = projectCompleteAuthoredView(
      authoredViewNet({ x: 0, y: 0 }, { x: 100, y: 0 }, null),
      "authored",
    );

    expect(geometry?.arcs[0]?.points).toHaveLength(2);
  });

  it("rejects an authored route containing a diagonal segment", () => {
    expect(projectCompleteAuthoredView(
      authoredViewNet(
        { x: 0, y: 0 },
        { x: 100, y: 100 },
        [{ x: 50, y: 50 }],
      ),
      "authored",
    )).toBeNull();
  });

  it("rejects a route whose handle fingerprint does not match its indexed arc", () => {
    expect(projectCompleteAuthoredView(
      authoredViewNet(
        { x: 0, y: 0 },
        { x: 100, y: 0 },
        [{ x: 50, y: 0 }],
        "stale",
      ),
      "authored",
    )).toBeNull();
  });

  it("rejects unsafe authored center and route magnitudes", () => {
    expect(projectCompleteAuthoredView(
      authoredViewNet({ x: 1_000_000.001, y: 0 }, { x: 100, y: 0 }, null),
      "authored",
    )).toBeNull();
    expect(projectCompleteAuthoredView(
      authoredViewNet(
        { x: 0, y: 0 },
        { x: 100, y: 0 },
        [{ x: -1_000_000.001, y: 0 }],
      ),
      "authored",
    )).toBeNull();
  });

  it("enforces per-route and whole-view authored point budgets", () => {
    expect(projectCompleteAuthoredView(
      authoredViewNet(
        { x: 0, y: 0 },
        { x: 100, y: 0 },
        Array.from({ length: 256 }, () => ({ x: 0, y: 0 })),
      ),
      "authored",
    )).not.toBeNull();
    expect(projectCompleteAuthoredView(
      authoredViewNet(
        { x: 0, y: 0 },
        { x: 100, y: 0 },
        Array.from({ length: 257 }, () => ({ x: 0, y: 0 })),
      ),
      "authored",
    )).toBeNull();
    expect(projectCompleteAuthoredView(
      netWithRouteBudget(129, 255),
      "authored",
    )).toBeNull();
  });

  it("rejects authored bounds that overflow the normalized canvas budget", () => {
    expect(projectCompleteAuthoredView(
      authoredViewNet({ x: -20_000, y: 0 }, { x: 20_000, y: 0 }, null),
      "authored",
    )).toBeNull();
  });

  it("rounds canvas, centers, and route points to 0.001 CSS pixels", () => {
    const geometry = projectCompleteAuthoredView(
      authoredViewNet(
        { x: 0.0004, y: 0.0004 },
        { x: 100.0006, y: 100.0006 },
        null,
      ),
      "authored",
    );

    expect(geometry?.canvas).toEqual({ width: 196, height: 200 });
    expect(geometry?.nodes.map((node) => node.center)).toEqual([
      { x: 64, y: 48 },
      { x: 164, y: 148 },
    ]);
    expect(geometry?.arcs[0]?.points).toEqual([
      { x: 64, y: 48 },
      { x: 164, y: 48 },
      { x: 164, y: 148 },
    ]);
  });
});
