import type { Marking, Net, ReadonlyJsonObject } from "@velocitron/core";

import type { StructuralWarning } from "../state/types.js";
import {
  arcGeometryId,
  type LayoutArcGeometry,
  type LayoutGeometry,
  type LayoutNodeGeometry,
  type LayoutPoint,
  nodeGeometryId,
  validatedArcHandle,
} from "./client.js";

interface DslView {
  readonly positions: Readonly<Record<string, LayoutPoint>>;
  readonly routes: Readonly<Record<string, { readonly points: readonly LayoutPoint[] }>>;
  readonly valid: boolean;
}

interface DslMetadata {
  readonly markings: Readonly<Record<string, Marking>>;
  readonly views: Readonly<Record<string, DslView>>;
}

const EMPTY_METADATA: DslMetadata = Object.freeze({
  markings: Object.freeze({}),
  views: Object.freeze({}),
});
const PLACE_SIZE = Object.freeze({ width: 96, height: 64 });
const TRANSITION_SIZE = Object.freeze({ width: 32, height: 72 });
const CANVAS_PADDING = 16;
const MAX_AUTHORED_COORDINATE_MAGNITUDE = 1_000_000;
const MAX_AUTHORED_ROUTE_POINTS = 256;
const MAX_TOTAL_AUTHORED_ROUTE_POINTS = 32_768;
const MAX_AUTHORED_CANVAS_CSS_PIXELS = 32_768;

export const INCOMPLETE_VIEW_WARNING: StructuralWarning = Object.freeze({
  kind: "layout-fallback",
  message: "The selected authored view is incomplete; showing a whole-net automatic layout without mixing authored positions.",
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function point(value: unknown): LayoutPoint | null {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 2 ||
    typeof value.x !== "number" ||
    !Number.isFinite(value.x) ||
    typeof value.y !== "number" ||
    !Number.isFinite(value.y)
  ) {
    return null;
  }
  return Object.freeze({ x: value.x, y: value.y });
}

function readDslMetadata(net: Net): DslMetadata {
  const envelope = net.annotations?.["petrinet.dsl/v1"];
  if (!isRecord(envelope)) return EMPTY_METADATA;

  const markings: Record<string, Marking> = Object.create(null) as Record<string, Marking>;
  if (isRecord(envelope.markings)) {
    for (const [name, value] of Object.entries(envelope.markings)) {
      if (isRecord(value)) markings[name] = value as unknown as Marking;
    }
  }

  const views: Record<string, DslView> = Object.create(null) as Record<string, DslView>;
  let totalRoutePoints = 0;
  if (isRecord(envelope.views)) {
    for (const [name, rawView] of Object.entries(envelope.views)) {
      if (!isRecord(rawView) || !isRecord(rawView.positions) || !isRecord(rawView.routes)) continue;
      let valid = true;
      const positions: Record<string, LayoutPoint> = Object.create(null) as Record<string, LayoutPoint>;
      for (const [semanticId, rawPoint] of Object.entries(rawView.positions)) {
        const parsedPoint = point(rawPoint);
        if (
          parsedPoint === null ||
          Math.abs(parsedPoint.x) > MAX_AUTHORED_COORDINATE_MAGNITUDE ||
          Math.abs(parsedPoint.y) > MAX_AUTHORED_COORDINATE_MAGNITUDE
        ) {
          valid = false;
          continue;
        }
        positions[semanticId] = parsedPoint;
      }
      const routes: Record<string, { readonly points: readonly LayoutPoint[] }> = Object.create(null) as Record<string, { readonly points: readonly LayoutPoint[] }>;
      for (const [handle, rawRoute] of Object.entries(rawView.routes)) {
        if (
          !isRecord(rawRoute) ||
          rawRoute.style !== "orthogonal" ||
          !Array.isArray(rawRoute.points) ||
          rawRoute.points.length === 0 ||
          rawRoute.points.length > MAX_AUTHORED_ROUTE_POINTS
        ) {
          valid = false;
          continue;
        }
        totalRoutePoints += rawRoute.points.length;
        if (totalRoutePoints > MAX_TOTAL_AUTHORED_ROUTE_POINTS) valid = false;
        const parsedPoints = rawRoute.points.map(point);
        if (
          parsedPoints.some((item) =>
            item === null ||
            Math.abs(item.x) > MAX_AUTHORED_COORDINATE_MAGNITUDE ||
            Math.abs(item.y) > MAX_AUTHORED_COORDINATE_MAGNITUDE
          )
        ) {
          valid = false;
          continue;
        }
        routes[handle] = Object.freeze({
          points: Object.freeze(parsedPoints as LayoutPoint[]),
        });
      }
      views[name] = Object.freeze({
        positions: Object.freeze(positions),
        routes: Object.freeze(routes),
        valid,
      });
    }
  }
  if (totalRoutePoints > MAX_TOTAL_AUTHORED_ROUTE_POINTS) {
    for (const [name, view] of Object.entries(views)) {
      views[name] = Object.freeze({ ...view, valid: false });
    }
  }

  return Object.freeze({
    markings: Object.freeze(markings),
    views: Object.freeze(views),
  });
}

export interface AuthoredNetMetadata {
  readonly viewNames: readonly string[];
  readonly markingNames: readonly string[];
  readonly markings: Readonly<Record<string, Marking>>;
}

export function authoredNetMetadata(net: Net): AuthoredNetMetadata {
  const metadata = readDslMetadata(net);
  return Object.freeze({
    viewNames: Object.freeze(Object.keys(metadata.views).sort()),
    markingNames: Object.freeze(Object.keys(metadata.markings).sort()),
    markings: metadata.markings,
  });
}

function endpointNodeId(net: Net, arcIndex: number, endpoint: "from" | "to"): string {
  const arc = net.arcs[arcIndex];
  if (arc === undefined) throw new RangeError(`Unknown arc index ${arcIndex}.`);
  const value = arc[endpoint];
  return value.place === undefined
    ? nodeGeometryId("transition", value.transition)
    : nodeGeometryId("place", value.place);
}

/** Returns null unless every place and transition has one safe authored position. */
export function projectCompleteAuthoredView(net: Net, viewName: string): LayoutGeometry | null {
  const metadata = readDslMetadata(net);
  const view = metadata.views[viewName];
  if (view === undefined || !view.valid) return null;
  const expectedSemanticIds = [
    ...net.places.map((place) => `place:${place.name}`),
    ...net.transitions.map((transition) => `transition:${transition.name}`),
  ];
  if (
    Object.keys(view.positions).length !== expectedSemanticIds.length ||
    expectedSemanticIds.some((semanticId) => view.positions[semanticId] === undefined)
  ) {
    return null;
  }

  const rawNodes: LayoutNodeGeometry[] = [];
  const centerById: Record<string, LayoutPoint> = Object.create(null) as Record<string, LayoutPoint>;
  let minimumX = Number.POSITIVE_INFINITY;
  let minimumY = Number.POSITIVE_INFINITY;
  let maximumX = Number.NEGATIVE_INFINITY;
  let maximumY = Number.NEGATIVE_INFINITY;
  for (const semanticId of expectedSemanticIds) {
    const separator = semanticId.indexOf(":");
    const kind = semanticId.slice(0, separator) as "place" | "transition";
    const name = semanticId.slice(separator + 1);
    const center = view.positions[semanticId] as LayoutPoint;
    const size = kind === "place" ? PLACE_SIZE : TRANSITION_SIZE;
    const id = nodeGeometryId(kind, name);
    rawNodes.push({ id, center, size });
    centerById[id] = center;
    minimumX = Math.min(minimumX, center.x - size.width / 2);
    minimumY = Math.min(minimumY, center.y - size.height / 2);
    maximumX = Math.max(maximumX, center.x + size.width / 2);
    maximumY = Math.max(maximumY, center.y + size.height / 2);
  }

  const routeByArcIndex: Record<number, readonly LayoutPoint[]> = Object.create(null) as Record<number, readonly LayoutPoint[]>;
  const arcIndexByHandle = new Map<string, number>();
  for (let index = 0; index < net.arcs.length; index += 1) {
    const handle = validatedArcHandle(net, index);
    if (handle !== null) arcIndexByHandle.set(handle, index);
  }
  for (const [handle, route] of Object.entries(view.routes)) {
    const index = arcIndexByHandle.get(handle);
    if (index === undefined) return null;
    routeByArcIndex[index] = route.points;
  }

  const rawArcs: LayoutArcGeometry[] = [];
  for (let index = 0; index < net.arcs.length; index += 1) {
    const from = centerById[endpointNodeId(net, index, "from")] as LayoutPoint;
    const to = centerById[endpointNodeId(net, index, "to")] as LayoutPoint;
    const authoredRoute = routeByArcIndex[index];
    const points: readonly LayoutPoint[] = authoredRoute === undefined
      ? from.x === to.x || from.y === to.y
        ? [from, to]
        : [from, Object.freeze({ x: to.x, y: from.y }), to]
      : [from, ...authoredRoute, to];
    if (points.some((routePoint, pointIndex) => {
      if (pointIndex === 0) return false;
      const previous = points[pointIndex - 1] as LayoutPoint;
      return previous.x !== routePoint.x && previous.y !== routePoint.y;
    })) {
      return null;
    }
    rawArcs.push({ id: arcGeometryId(net, index), points });
  }
  for (const arc of rawArcs) {
    for (const routePoint of arc.points) {
      minimumX = Math.min(minimumX, routePoint.x);
      minimumY = Math.min(minimumY, routePoint.y);
      maximumX = Math.max(maximumX, routePoint.x);
      maximumY = Math.max(maximumY, routePoint.y);
    }
  }

  const rounded = (value: number): number => {
    const result = Math.round(value * 1_000) / 1_000;
    return Object.is(result, -0) ? 0 : result;
  };
  const width = rounded(maximumX - minimumX + CANVAS_PADDING * 2);
  const height = rounded(maximumY - minimumY + CANVAS_PADDING * 2);
  if (
    ![minimumX, minimumY, maximumX, maximumY, width, height].every(Number.isFinite) ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_AUTHORED_CANVAS_CSS_PIXELS ||
    height > MAX_AUTHORED_CANVAS_CSS_PIXELS
  ) {
    return null;
  }
  const translateX = CANVAS_PADDING - minimumX;
  const translateY = CANVAS_PADDING - minimumY;
  const nodes = rawNodes.map((node): LayoutNodeGeometry => Object.freeze({
    ...node,
    center: Object.freeze({
      x: rounded(node.center.x + translateX),
      y: rounded(node.center.y + translateY),
    }),
  }));
  const arcs = rawArcs.map((arc): LayoutArcGeometry => Object.freeze({
    id: arc.id,
    points: Object.freeze(arc.points.map((routePoint) => Object.freeze({
      x: rounded(routePoint.x + translateX),
      y: rounded(routePoint.y + translateY),
    }))),
  }));
  if (
    nodes.some((node) =>
      node.center.x - node.size.width / 2 < 0 ||
      node.center.x + node.size.width / 2 > width ||
      node.center.y - node.size.height / 2 < 0 ||
      node.center.y + node.size.height / 2 > height
    ) ||
    arcs.some((arc) => arc.points.some((routePoint) =>
      routePoint.x < 0 ||
      routePoint.x > width ||
      routePoint.y < 0 ||
      routePoint.y > height
    ))
  ) {
    return null;
  }

  return Object.freeze({
    canvas: Object.freeze({ width, height }),
    nodes: Object.freeze(nodes),
    arcs: Object.freeze(arcs),
  });
}

export function markingForSelection(net: Net, name: string): Marking | null {
  if (name === "initial") return net.initialMarking ?? Object.freeze({});
  return readDslMetadata(net).markings[name] ?? null;
}

export function withLayoutFallbackWarning(
  warnings: readonly StructuralWarning[],
): readonly StructuralWarning[] {
  if (warnings.some((warning) => warning.kind === "layout-fallback")) return warnings;
  return Object.freeze([...warnings, INCOMPLETE_VIEW_WARNING]);
}
