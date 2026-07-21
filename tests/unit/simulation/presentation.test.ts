import { parseNet, type FiringRecord, type Marking, type Net } from "@velocitron/core";
import { describe, expect, it } from "vitest";

import { presentStructuralSnapshot } from "../../../src/browser/simulation/presentation";
import {
  arcGeometryId,
  nodeGeometryId,
  type LayoutGeometry,
} from "../../../src/browser/layout/client";
import type { CommittedSimulation } from "../../../src/browser/state/types";

const NET = parseNet({
  name: "crossing",
  places: [
    { name: "arrival", accepts: ["arrival"] },
    { name: "latest", accepts: ["sample"] },
    { name: "open_alert", accepts: ["alert"] },
    { name: "alert_out", accepts: ["alert"] },
  ],
  transitions: [{ name: "detect", handler: "detect@ingest" }],
  arcs: [
    {
      from: { place: "arrival" },
      to: { transition: "detect" },
      consume: {
        type: "arrival",
        mode: "consume",
        weight: 1,
        predicate: { cel: 'source == "co2mon"' },
      },
    },
    {
      from: { place: "latest" },
      to: { transition: "detect" },
      consume: {
        type: "sample",
        mode: "read",
        weight: 1,
        predicate: { handler: "fresh-sample" },
      },
    },
    {
      from: { place: "open_alert" },
      to: { transition: "detect" },
      consume: { type: "alert", mode: "inhibit", weight: 1 },
    },
    {
      from: { transition: "detect" },
      to: { place: "alert_out" },
      produce: { type: "alert", destination: "alert_out" },
    },
  ],
});

function geometryFor(net: Net): LayoutGeometry {
  const nodes = [
    ...net.places.map((place) => nodeGeometryId("place", place.name)),
    ...net.transitions.map((transition) => nodeGeometryId("transition", transition.name)),
  ].map((id, index) => ({
    id,
    center: { x: 50 + index * 100, y: 50 },
    size: { width: 80, height: 40 },
  }));
  const arcs = net.arcs.map((_, index) => ({
    id: arcGeometryId(net, index),
    points: [{ x: 0, y: 0 }, { x: 10, y: 10 }],
  }));
  return { canvas: { width: 800, height: 200 }, nodes, arcs };
}

function committed(
  net: Net,
): CommittedSimulation<Net, LayoutGeometry, Marking, FiringRecord> {
  return {
    revision: 0,
    net,
    geometry: geometryFor(net),
    warnings: [],
    availableViews: [],
    selectedView: null,
    availableMarkings: [],
    selectedMarking: "initial",
    marking: {},
    enabledTransitions: [],
    history: { snapshots: [], cursor: 0 },
  };
}

describe("presentStructuralSnapshot node annotations", () => {
  it("threads place accepted colors and transition handlers into node details", () => {
    // given: a net with declared accepts and an authored transition handler
    const snapshot = committed(NET);

    // when
    const presentation = presentStructuralSnapshot(snapshot);

    // then: each place carries its accepted colors
    expect(presentation.places.map((place) => place.accepts)).toEqual([
      ["arrival"],
      ["sample"],
      ["alert"],
      ["alert"],
    ]);
    // and: the transition carries its authored handler ref
    expect(presentation.transitions[0]?.handler).toBe("detect@ingest");
  });
});

describe("presentStructuralSnapshot arc inscriptions", () => {
  it("threads arc predicates into arc details and descriptions", () => {
    // given: a net whose consume arc carries a CEL predicate and whose read
    // arc carries a handler predicate
    const snapshot = committed(NET);

    // when
    const presentation = presentStructuralSnapshot(snapshot);

    // then: the CEL predicate survives verbatim on the ArcDetail
    const consume = presentation.arcs[0];
    expect(consume?.predicate).toEqual({ cel: 'source == "co2mon"' });
    expect(consume?.description).toBe('consume arrival if source == "co2mon"');
    // and: a handler predicate is described as a call
    const read = presentation.arcs[1];
    expect(read?.predicate).toEqual({ handler: "fresh-sample" });
    expect(read?.description).toBe("read sample if fresh-sample()");
    // and: predicate-free arcs carry no predicate and an unchanged description
    const inhibit = presentation.arcs[2];
    expect(inhibit?.predicate).toBeUndefined();
    expect(inhibit?.description).toBe("inhibit alert");
    const produce = presentation.arcs[3];
    expect(produce?.predicate).toBeUndefined();
    expect(produce?.description).toBe("produce alert");
  });
});
