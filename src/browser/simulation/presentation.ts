import type { FiringRecord, Marking, Net } from "@velocitron/core";

import type { CanvasPresentation } from "../components/CanvasPanel.js";
import {
  arcGeometryId,
  type LayoutGeometry,
  nodeGeometryId,
} from "../layout/client.js";
import type { CommittedSimulation } from "../state/types.js";

function markingSummary(marking: Marking, place: string): string {
  const tokens = marking[place] ?? [];
  if (tokens.length === 0) return "0 tokens";
  const countByType: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const token of tokens) countByType[token.type] = (countByType[token.type] ?? 0) + 1;
  return Object.entries(countByType)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([type, count]) => `${type} × ${count}`)
    .join(", ");
}

export function presentStructuralSnapshot(
  snapshot: CommittedSimulation<Net, LayoutGeometry, Marking, FiringRecord>,
): CanvasPresentation {
  const enabled = new Set(snapshot.enabledTransitions);
  const geometryByNode = new Map(snapshot.geometry.nodes.map((node) => [node.id, node]));
  const geometryByArc = new Map(snapshot.geometry.arcs.map((arc) => [arc.id, arc]));
  return Object.freeze({
    canvas: snapshot.geometry.canvas,
    places: Object.freeze(snapshot.net.places.map((place) => {
      const geometry = geometryByNode.get(nodeGeometryId("place", place.name));
      if (geometry === undefined) {
        throw new Error(`Layout is missing place ${place.name}.`);
      }
      const tokens = snapshot.marking[place.name] ?? [];
      return Object.freeze({
        id: place.name,
        label: place.name,
        description: markingSummary(snapshot.marking, place.name),
        accepts: place.accepts,
        center: geometry.center,
        size: geometry.size,
        tokenCount: tokens.length,
        tokens,
      });
    })),
    transitions: Object.freeze(snapshot.net.transitions.map((transition) => {
      const geometry = geometryByNode.get(nodeGeometryId("transition", transition.name));
      if (geometry === undefined) {
        throw new Error(`Layout is missing transition ${transition.name}.`);
      }
      const isEnabled = enabled.has(transition.name);
      return Object.freeze({
        id: transition.name,
        label: transition.name,
        description: isEnabled ? "enabled" : "disabled",
        handler: transition.handler,
        center: geometry.center,
        size: geometry.size,
        enabled: isEnabled,
      });
    })),
    arcs: Object.freeze(snapshot.net.arcs.map((arc, index) => {
      const from = arc.from.place ?? arc.from.transition;
      const to = arc.to.place ?? arc.to.transition;
      const mode = arc.consume?.mode ?? "produce";
      const facts = arc.consume ?? arc.produce;
      const weight = arc.consume?.weight ?? 1;
      const predicate = arc.consume?.predicate;
      const predicateSuffix = predicate === undefined
        ? ""
        : ` if ${predicate.cel ?? `${predicate.handler}()`}`;
      const geometry = geometryByArc.get(arcGeometryId(snapshot.net, index));
      if (geometry === undefined) {
        throw new Error(`Layout is missing arc ${index}.`);
      }
      return Object.freeze({
        id: `arc:${index}`,
        label: `${from} → ${to}`,
        description: `${mode} ${facts.type}${weight === 1 ? "" : ` × ${weight}`}${predicateSuffix}`,
        source: Object.freeze({
          kind: arc.from.place === undefined ? "transition" as const : "place" as const,
          id: from,
        }),
        target: Object.freeze({
          kind: arc.to.place === undefined ? "transition" as const : "place" as const,
          id: to,
        }),
        mode,
        type: facts.type,
        weight,
        predicate,
        points: geometry.points,
      });
    })),
    marking: Object.freeze(snapshot.net.places.map((place) => {
      const tokens = snapshot.marking[place.name] ?? [];
      return Object.freeze({
        place: place.name,
        summary: markingSummary(snapshot.marking, place.name),
        tokenCount: tokens.length,
        tokens,
      });
    })),
    enabledTransitions: Object.freeze([...snapshot.enabledTransitions]),
  });
}
