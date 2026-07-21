import {
  execFile,
  spawn,
  type ChildProcessWithoutNullStreams,
  type SpawnOptions,
} from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TextDecoder } from "node:util";

import { parseNet, type Net } from "@velocitron/core";

export const LAYOUT_LIMITS = Object.freeze({
  requestBodyBytes: 512 * 1024,
  elements: 500,
  arcs: 2_000,
  processMilliseconds: 2_000,
  requestMilliseconds: 3_000,
  stdoutBytes: 8 * 1024 * 1024,
  stderrBytes: 64 * 1024,
  concurrentProcesses: 2,
  queuedRequests: 8,
  canvasCssPixels: 32_768,
  terminationGraceMilliseconds: 100,
});

const GRAPHVIZ_EXECUTABLE = "dot";
export const PINNED_GRAPHVIZ_VERSION = "15.1.0";
const GRAPHVIZ_ARGUMENTS = Object.freeze(["-Tjson0"] as const);
const GRAPHVIZ_ENVIRONMENT = Object.freeze({
  HOME: "",
  LANG: "C.UTF-8",
  LC_ALL: "C.UTF-8",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
});
const MAX_DOT_BYTES = 4 * 1024 * 1024;
const CSS_PIXELS_PER_POINT = 96 / 72;
const CSS_PIXELS_PER_INCH = 96;
const PLACE_MINIMUM_HEIGHT_INCHES = 64 / CSS_PIXELS_PER_INCH;
const TRANSITION_MINIMUM_HEIGHT_INCHES = 72 / CSS_PIXELS_PER_INCH;
const CANVAS_PADDING = 16;
const REQUEST_ID_MAX_BYTES = 256;
const MAX_ROUTE_POINTS = 10_000;
const MAX_TOTAL_ROUTE_POINTS = 32_768;

export type LayoutDirection = "TB" | "LR" | "BT" | "RL";

export interface LayoutRequest {
  readonly requestId: string;
  readonly revision: number;
  readonly direction: LayoutDirection;
  readonly net: Net;
}

export interface NormalizedPoint {
  readonly x: number;
  readonly y: number;
}

export interface NormalizedNodeGeometry {
  readonly id: string;
  readonly center: NormalizedPoint;
  readonly size: {
    readonly width: number;
    readonly height: number;
  };
}

export interface NormalizedArcGeometry {
  readonly id: string;
  readonly points: readonly NormalizedPoint[];
}

export interface NormalizedGeometry {
  readonly canvas: {
    readonly width: number;
    readonly height: number;
  };
  readonly nodes: readonly NormalizedNodeGeometry[];
  readonly arcs: readonly NormalizedArcGeometry[];
}

export interface LayoutSuccessResponse {
  readonly ok: true;
  readonly requestId: string;
  readonly revision: number;
  readonly geometry: NormalizedGeometry;
}

export type LayoutErrorKind =
  | "invalid-request"
  | "invalid-net"
  | "layout-limit"
  | "layout-busy"
  | "layout-unavailable"
  | "layout-timeout"
  | "layout-failed";

export interface LayoutErrorResponse {
  readonly ok: false;
  readonly error: {
    readonly kind: LayoutErrorKind;
    readonly message: string;
  };
}

export type LayoutResponse = LayoutSuccessResponse | LayoutErrorResponse;

const ERROR_MESSAGES: Readonly<Record<LayoutErrorKind, string>> = Object.freeze({
  "invalid-request": "Invalid layout request.",
  "invalid-net": "The net is invalid.",
  "layout-limit": "The layout request exceeds a resource limit.",
  "layout-busy": "The layout service is busy.",
  "layout-unavailable": "The layout service is unavailable.",
  "layout-timeout": "The layout request timed out.",
  "layout-failed": "The layout engine failed.",
});

export class LayoutOperationError extends Error {
  readonly kind: LayoutErrorKind;

  constructor(kind: LayoutErrorKind) {
    super(ERROR_MESSAGES[kind]);
    this.name = "LayoutOperationError";
    this.kind = kind;
  }
}

export class LayoutCancelledError extends Error {
  constructor() {
    super("Layout request cancelled.");
    this.name = "LayoutCancelledError";
  }
}

export function toLayoutErrorResponse(
  error: LayoutOperationError,
): LayoutErrorResponse {
  return {
    ok: false,
    error: {
      kind: error.kind,
      message: ERROR_MESSAGES[error.kind],
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const actual = Object.keys(value);
  return (
    actual.length === expected.length &&
    expected.every((key) => Object.hasOwn(value, key))
  );
}

function isRequestId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    Buffer.byteLength(value, "utf8") <= REQUEST_ID_MAX_BYTES &&
    !/[\u0000-\u001f\u007f-\u009f]/u.test(value)
  );
}

function isDirection(value: unknown): value is LayoutDirection {
  return value === "TB" || value === "LR" || value === "BT" || value === "RL";
}

export function parseLayoutRequest(value: unknown): LayoutRequest {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["requestId", "revision", "direction", "net"]) ||
    !isRequestId(value.requestId) ||
    !Number.isSafeInteger(value.revision) ||
    (value.revision as number) < 0 ||
    !isDirection(value.direction)
  ) {
    throw new LayoutOperationError("invalid-request");
  }

  let net: Net;
  try {
    net = parseNet(value.net);
  } catch {
    throw new LayoutOperationError("invalid-net");
  }

  if (
    net.places.length + net.transitions.length > LAYOUT_LIMITS.elements ||
    net.arcs.length > LAYOUT_LIMITS.arcs
  ) {
    throw new LayoutOperationError("layout-limit");
  }

  return {
    requestId: value.requestId,
    revision: value.revision as number,
    direction: value.direction,
    net,
  };
}

type NetArc = Net["arcs"][number];

interface PlannedNode {
  readonly id: string;
  readonly dotName: string;
  readonly label: string;
  readonly kind: "place" | "transition";
}

interface PlannedArc {
  readonly id: string;
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly label: string;
  readonly mode: "consume" | "read" | "inhibit" | "produce";
}

export interface LayoutPlan {
  readonly direction: LayoutDirection;
  readonly nodes: readonly PlannedNode[];
  readonly arcs: readonly PlannedArc[];
}

function encodeIdentityPart(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function endpointName(endpoint: NetArc["from"] | NetArc["to"]): string {
  return endpoint.place !== undefined ? endpoint.place : endpoint.transition;
}

function arcFacts(arc: NetArc): {
  readonly type: string;
  readonly mode: PlannedArc["mode"];
  readonly weight: number;
} {
  if (arc.consume !== undefined) {
    return {
      type: arc.consume.type,
      mode: arc.consume.mode,
      weight: arc.consume.weight,
    };
  }
  return { type: arc.produce.type, mode: "produce", weight: 1 };
}

interface ArcFingerprint {
  readonly from: NetArc["from"];
  readonly to: NetArc["to"];
  readonly type: string;
  readonly mode: PlannedArc["mode"];
}

function arcFingerprint(arc: NetArc): ArcFingerprint {
  const facts = arcFacts(arc);
  return {
    from: arc.from,
    to: arc.to,
    type: facts.type,
    mode: facts.mode,
  };
}

function endpointMatches(value: unknown, expected: NetArc["from"] | NetArc["to"]): boolean {
  if (!isRecord(value)) return false;
  if (expected.place !== undefined) {
    return hasExactKeys(value, ["place"]) && value.place === expected.place;
  }
  return hasExactKeys(value, ["transition"]) && value.transition === expected.transition;
}

function fingerprintMatches(value: unknown, expected: ArcFingerprint): boolean {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["from", "to", "type", "mode"]) &&
    endpointMatches(value.from, expected.from) &&
    endpointMatches(value.to, expected.to) &&
    value.type === expected.type &&
    value.mode === expected.mode
  );
}

function validatedArcHandle(net: Net, index: number): string | null {
  const arc = net.arcs[index];
  if (arc === undefined) throw new RangeError(`Unknown arc index ${index}.`);
  const envelope = net.annotations?.["petrinet.dsl/v1"];
  if (!isRecord(envelope) || !isRecord(envelope.arcHandles)) return null;

  let matched: string | null = null;
  const fingerprint = arcFingerprint(arc);
  for (const [handle, value] of Object.entries(envelope.arcHandles)) {
    if (
      !isRecord(value) ||
      !hasExactKeys(value, ["index", "fingerprint"]) ||
      value.index !== index ||
      !fingerprintMatches(value.fingerprint, fingerprint)
    ) {
      continue;
    }
    if (matched !== null) return null;
    matched = handle;
  }
  return matched;
}

export function arcGeometryId(net: Net, index: number): string {
  const arc = net.arcs[index];
  if (arc === undefined) throw new RangeError(`Unknown arc index ${index}.`);
  const fingerprint = encodeIdentityPart(JSON.stringify(arcFingerprint(arc)));
  const handle = validatedArcHandle(net, index);
  return handle === null
    ? `arc:i:${index}:${fingerprint}`
    : `arc:h:${encodeIdentityPart(handle)}:${fingerprint}`;
}

/**
 * The exact color string "token" is the generic-token convention for
 * classical/uncolored nets; layout labels omit it — mirroring the canvas
 * presentation — so Graphviz reserves no space for a label the client
 * never renders (spec/net-schema.md, "Tokens and marking").
 */
const GENERIC_TOKEN_TYPE = "token";

function arcLabel(
  type: string,
  mode: PlannedArc["mode"],
  weight: number,
): string {
  const parts: string[] = mode === "consume" || mode === "produce" ? [] : [mode];
  if (type !== GENERIC_TOKEN_TYPE) parts.push(type);
  if (weight !== 1) parts.push(`× ${weight}`);
  return parts.join(" ");
}

export function createLayoutPlan(
  net: Net,
  direction: LayoutDirection,
): LayoutPlan {
  const nodes: PlannedNode[] = [];
  const nodeIds = new Map<string, string>();

  for (const place of net.places) {
    const id = `place:${encodeIdentityPart(place.name)}`;
    const acceptedColors = place.accepts.filter(
      (color) => color !== GENERIC_TOKEN_TYPE,
    );
    nodes.push({
      id,
      dotName: `n${nodes.length}`,
      label: acceptedColors.length === 0
        ? place.name
        : `${place.name}\n⟨${acceptedColors.join(", ")}⟩`,
      kind: "place",
    });
    nodeIds.set(`place\0${place.name}`, id);
  }
  for (const transition of net.transitions) {
    const id = `transition:${encodeIdentityPart(transition.name)}`;
    nodes.push({
      id,
      dotName: `n${nodes.length}`,
      label: transition.handler === undefined
        ? transition.name
        : `${transition.name}\n${transition.handler}()`,
      kind: "transition",
    });
    nodeIds.set(`transition\0${transition.name}`, id);
  }

  const arcs = net.arcs.map((arc, index): PlannedArc => {
    const fromKind = arc.from.place !== undefined ? "place" : "transition";
    const toKind = arc.to.place !== undefined ? "place" : "transition";
    const from = endpointName(arc.from);
    const to = endpointName(arc.to);
    const fromNodeId = nodeIds.get(`${fromKind}\0${from}`);
    const toNodeId = nodeIds.get(`${toKind}\0${to}`);
    if (fromNodeId === undefined || toNodeId === undefined) {
      throw new LayoutOperationError("invalid-net");
    }
    const { type, mode, weight } = arcFacts(arc);
    return {
      id: arcGeometryId(net, index),
      fromNodeId,
      toNodeId,
      label: arcLabel(type, mode, weight),
      mode,
    };
  });

  return { direction, nodes, arcs };
}

function dotString(value: string): string {
  return JSON.stringify(value).replace(/</gu, "\\u003c").replace(/>/gu, "\\u003e");
}

export function generateDot(plan: LayoutPlan): string {
  const lines: string[] = [];
  let bytes = 0;
  const append = (line: string): void => {
    bytes += Buffer.byteLength(line, "utf8") + 1;
    if (bytes > MAX_DOT_BYTES) {
      throw new LayoutOperationError("layout-limit");
    }
    lines.push(line);
  };

  append("digraph G {");
  append(
    `  graph [bgcolor="transparent", charset="UTF-8", margin=0, outputorder="edgesfirst", pad=0, rankdir=${dotString(plan.direction)}, splines="spline"];`,
  );
  append(
    "  node [color=\"#334155\", fillcolor=\"#ffffff\", fixedsize=false, fontcolor=\"#0f172a\", fontname=\"Arial\", fontsize=12, margin=\"0.12,0.08\", penwidth=1.5, style=\"filled\"];",
  );
  append(
    "  edge [arrowsize=0.75, color=\"#475569\", fontcolor=\"#334155\", fontname=\"Arial\", fontsize=10, penwidth=1.25];",
  );

  const dotNameById = new Map<string, string>();
  for (const node of plan.nodes) {
    dotNameById.set(node.id, node.dotName);
    const [shape, minimumHeight] =
      node.kind === "place"
        ? ["ellipse", PLACE_MINIMUM_HEIGHT_INCHES]
        : ["box", TRANSITION_MINIMUM_HEIGHT_INCHES];
    append(
      `  ${dotString(node.dotName)} [height=${minimumHeight}, id=${dotString(node.id)}, label=${dotString(node.label)}, shape=${dotString(shape)}];`,
    );
  }
  for (const arc of plan.arcs) {
    const from = dotNameById.get(arc.fromNodeId);
    const to = dotNameById.get(arc.toNodeId);
    if (from === undefined || to === undefined) {
      throw new LayoutOperationError("invalid-net");
    }
    const fixedStyle =
      arc.mode === "read"
        ? 'arrowhead="normal", style="dashed"'
        : arc.mode === "inhibit"
          ? 'arrowhead="tee", style="dotted"'
          : 'arrowhead="normal", style="solid"';
    append(
      `  ${dotString(from)} -> ${dotString(to)} [${fixedStyle}, id=${dotString(arc.id)}, label=${dotString(arc.label)}];`,
    );
  }
  append("}");
  return `${lines.join("\n")}\n`;
}

interface GraphvizObject {
  readonly _gvid?: unknown;
  readonly name?: unknown;
  readonly id?: unknown;
  readonly pos?: unknown;
  readonly width?: unknown;
  readonly height?: unknown;
}

interface GraphvizEdge {
  readonly id?: unknown;
  readonly tail?: unknown;
  readonly head?: unknown;
  readonly pos?: unknown;
}

function finiteNumber(value: unknown): number {
  if (typeof value !== "string" && typeof value !== "number") {
    throw new LayoutOperationError("layout-failed");
  }
  if (typeof value === "string" && value.trim() === "") {
    throw new LayoutOperationError("layout-failed");
  }
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) {
    throw new LayoutOperationError("layout-failed");
  }
  return parsed;
}

function commaNumbers(value: unknown, count: number): number[] {
  if (typeof value !== "string") {
    throw new LayoutOperationError("layout-failed");
  }
  const parts = value.split(",");
  if (parts.length !== count) {
    throw new LayoutOperationError("layout-failed");
  }
  return parts.map(finiteNumber);
}

function rounded(value: number): number {
  const result = Math.round(value * 1_000) / 1_000;
  return Object.is(result, -0) ? 0 : result;
}

function clampRoundedCoordinate(value: number, minimum: number, maximum: number): number {
  const roundedMinimum = Math.ceil(minimum * 1_000) / 1_000;
  const roundedMaximum = Math.floor(maximum * 1_000) / 1_000;
  if (roundedMinimum > roundedMaximum) {
    throw new LayoutOperationError("layout-failed");
  }
  return Math.min(roundedMaximum, Math.max(roundedMinimum, rounded(value)));
}

function parseRoute(value: unknown): readonly [number, number][] {
  if (typeof value !== "string" || value.length === 0 || value.includes(";")) {
    throw new LayoutOperationError("layout-failed");
  }
  const ordinary: [number, number][] = [];
  let start: [number, number] | undefined;
  let end: [number, number] | undefined;
  for (const token of value.trim().split(/\s+/u)) {
    const parts = token.split(",");
    if (parts.length === 2) {
      ordinary.push([finiteNumber(parts[0]), finiteNumber(parts[1])]);
      continue;
    }
    if (parts.length !== 3 || (parts[0] !== "s" && parts[0] !== "e")) {
      throw new LayoutOperationError("layout-failed");
    }
    const point: [number, number] = [
      finiteNumber(parts[1]),
      finiteNumber(parts[2]),
    ];
    if (parts[0] === "s") {
      if (start !== undefined) {
        throw new LayoutOperationError("layout-failed");
      }
      start = point;
    } else {
      if (end !== undefined) {
        throw new LayoutOperationError("layout-failed");
      }
      end = point;
    }
  }
  const points = [...(start === undefined ? [] : [start]), ...ordinary, ...(end === undefined ? [] : [end])];
  if (points.length < 2 || points.length > MAX_ROUTE_POINTS) {
    throw new LayoutOperationError("layout-failed");
  }
  return points;
}

function within(value: number, minimum: number, maximum: number): boolean {
  return value >= minimum - 0.01 && value <= maximum + 0.01;
}

export function normalizeGraphvizOutput(
  output: string,
  plan: LayoutPlan,
): NormalizedGeometry {
  let decoded: unknown;
  try {
    decoded = JSON.parse(output);
  } catch {
    throw new LayoutOperationError("layout-failed");
  }
  if (!isRecord(decoded)) {
    throw new LayoutOperationError("layout-failed");
  }

  const [minimumX, minimumY, maximumX, maximumY] = commaNumbers(decoded.bb, 4);
  if (maximumX < minimumX || maximumY < minimumY) {
    throw new LayoutOperationError("layout-failed");
  }
  const canvasWidth = (maximumX - minimumX) * CSS_PIXELS_PER_POINT + 2 * CANVAS_PADDING;
  const canvasHeight = (maximumY - minimumY) * CSS_PIXELS_PER_POINT + 2 * CANVAS_PADDING;
  if (
    !Number.isFinite(canvasWidth) ||
    !Number.isFinite(canvasHeight) ||
    canvasWidth > LAYOUT_LIMITS.canvasCssPixels ||
    canvasHeight > LAYOUT_LIMITS.canvasCssPixels
  ) {
    throw new LayoutOperationError("layout-failed");
  }
  const roundedCanvasWidth = rounded(canvasWidth);
  const roundedCanvasHeight = rounded(canvasHeight);

  const rawObjects = decoded.objects === undefined && plan.nodes.length === 0 ? [] : decoded.objects;
  if (!Array.isArray(rawObjects) || rawObjects.length !== plan.nodes.length) {
    throw new LayoutOperationError("layout-failed");
  }
  const expectedNodes = new Map(plan.nodes.map((node) => [node.id, node]));
  const normalizedNodes = new Map<string, NormalizedNodeGeometry>();
  const nodeIdByGvid = new Map<number, string>();

  for (const rawObject of rawObjects) {
    if (!isRecord(rawObject)) {
      throw new LayoutOperationError("layout-failed");
    }
    const object = rawObject as GraphvizObject;
    if (
      typeof object.id !== "string" ||
      typeof object.name !== "string" ||
      !Number.isSafeInteger(object._gvid)
    ) {
      throw new LayoutOperationError("layout-failed");
    }
    const expected = expectedNodes.get(object.id);
    if (
      expected === undefined ||
      expected.dotName !== object.name ||
      normalizedNodes.has(object.id) ||
      nodeIdByGvid.has(object._gvid as number)
    ) {
      throw new LayoutOperationError("layout-failed");
    }
    const [x, y] = commaNumbers(object.pos, 2);
    const width = finiteNumber(object.width) * CSS_PIXELS_PER_INCH;
    const height = finiteNumber(object.height) * CSS_PIXELS_PER_INCH;
    if (width <= 0 || height <= 0) {
      throw new LayoutOperationError("layout-failed");
    }
    const normalizedX = (x - minimumX) * CSS_PIXELS_PER_POINT + CANVAS_PADDING;
    const normalizedY = (maximumY - y) * CSS_PIXELS_PER_POINT + CANVAS_PADDING;
    if (
      !within(normalizedX - width / 2, 0, canvasWidth) ||
      !within(normalizedX + width / 2, 0, canvasWidth) ||
      !within(normalizedY - height / 2, 0, canvasHeight) ||
      !within(normalizedY + height / 2, 0, canvasHeight)
    ) {
      throw new LayoutOperationError("layout-failed");
    }
    const roundedWidth = rounded(width);
    const roundedHeight = rounded(height);
    if (roundedWidth <= 0 || roundedHeight <= 0) {
      throw new LayoutOperationError("layout-failed");
    }
    normalizedNodes.set(object.id, {
      id: object.id,
      center: {
        x: clampRoundedCoordinate(
          normalizedX,
          roundedWidth / 2,
          roundedCanvasWidth - roundedWidth / 2,
        ),
        y: clampRoundedCoordinate(
          normalizedY,
          roundedHeight / 2,
          roundedCanvasHeight - roundedHeight / 2,
        ),
      },
      size: { width: roundedWidth, height: roundedHeight },
    });
    nodeIdByGvid.set(object._gvid as number, object.id);
  }

  const rawEdges = decoded.edges === undefined && plan.arcs.length === 0 ? [] : decoded.edges;
  if (!Array.isArray(rawEdges) || rawEdges.length !== plan.arcs.length) {
    throw new LayoutOperationError("layout-failed");
  }
  const expectedArcs = new Map(plan.arcs.map((arc) => [arc.id, arc]));
  const normalizedArcs = new Map<string, NormalizedArcGeometry>();

  let totalRoutePoints = 0;
  for (const rawEdge of rawEdges) {
    if (!isRecord(rawEdge)) {
      throw new LayoutOperationError("layout-failed");
    }
    const edge = rawEdge as GraphvizEdge;
    if (
      typeof edge.id !== "string" ||
      !Number.isSafeInteger(edge.tail) ||
      !Number.isSafeInteger(edge.head)
    ) {
      throw new LayoutOperationError("layout-failed");
    }
    const expected = expectedArcs.get(edge.id);
    if (expected === undefined || normalizedArcs.has(edge.id)) {
      throw new LayoutOperationError("layout-failed");
    }
    if (
      nodeIdByGvid.get(edge.tail as number) !== expected.fromNodeId ||
      nodeIdByGvid.get(edge.head as number) !== expected.toNodeId
    ) {
      throw new LayoutOperationError("layout-failed");
    }
    const rawPoints = parseRoute(edge.pos);
    totalRoutePoints += rawPoints.length;
    if (totalRoutePoints > MAX_TOTAL_ROUTE_POINTS) {
      throw new LayoutOperationError("layout-failed");
    }
    const points = rawPoints.map(([x, y]): NormalizedPoint => {
      const normalizedX = (x - minimumX) * CSS_PIXELS_PER_POINT + CANVAS_PADDING;
      const normalizedY = (maximumY - y) * CSS_PIXELS_PER_POINT + CANVAS_PADDING;
      if (
        !within(normalizedX, 0, canvasWidth) ||
        !within(normalizedY, 0, canvasHeight)
      ) {
        throw new LayoutOperationError("layout-failed");
      }
      return {
        x: clampRoundedCoordinate(normalizedX, 0, roundedCanvasWidth),
        y: clampRoundedCoordinate(normalizedY, 0, roundedCanvasHeight),
      };
    });
    normalizedArcs.set(edge.id, { id: edge.id, points });
  }

  const nodes = plan.nodes.map((node) => normalizedNodes.get(node.id));
  const arcs = plan.arcs.map((arc) => normalizedArcs.get(arc.id));
  if (nodes.some((node) => node === undefined) || arcs.some((arc) => arc === undefined)) {
    throw new LayoutOperationError("layout-failed");
  }
  return {
    canvas: { width: roundedCanvasWidth, height: roundedCanvasHeight },
    nodes: nodes as NormalizedNodeGeometry[],
    arcs: arcs as NormalizedArcGeometry[],
  };
}

export type SpawnGraphvizProcess = (
  command: string,
  arguments_: readonly string[],
  options: SpawnOptions,
) => ChildProcessWithoutNullStreams;

const defaultSpawnGraphviz: SpawnGraphvizProcess = (
  command,
  arguments_,
  options,
) => spawn(command, [...arguments_], options) as ChildProcessWithoutNullStreams;

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof LayoutOperationError ||
    signal.reason instanceof LayoutCancelledError
    ? signal.reason
    : new LayoutCancelledError();
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw abortReason(signal);
  }
}

function processError(error: unknown): LayoutOperationError {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
    ? new LayoutOperationError("layout-unavailable")
    : new LayoutOperationError("layout-failed");
}

export interface GraphvizExecutionOptions {
  readonly signal?: AbortSignal;
  readonly spawnProcess?: SpawnGraphvizProcess;
}

export async function executeGraphviz(
  dot: string,
  options: GraphvizExecutionOptions = {},
): Promise<string> {
  if (Buffer.byteLength(dot, "utf8") > MAX_DOT_BYTES) {
    throw new LayoutOperationError("layout-limit");
  }
  throwIfAborted(options.signal);

  const workspace = await mkdtemp(join(tmpdir(), "velocitron-layout-"));
  try {
    throwIfAborted(options.signal);
    const spawnProcess = options.spawnProcess ?? defaultSpawnGraphviz;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnProcess(GRAPHVIZ_EXECUTABLE, GRAPHVIZ_ARGUMENTS, {
        cwd: workspace,
        env: GRAPHVIZ_ENVIRONMENT,
        shell: false,
        stdio: "pipe",
        windowsHide: true,
      });
    } catch (error) {
      throw processError(error);
    }

    return await new Promise<string>((resolve, reject) => {
      const stdoutChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let terminalError: Error | undefined;
      let killTimer: NodeJS.Timeout | undefined;

      const terminate = (error: Error): void => {
        if (terminalError !== undefined) {
          return;
        }
        terminalError = error;
        stdoutChunks.length = 0;
        child.stdin.destroy();
        child.kill("SIGTERM");
        killTimer = setTimeout(() => {
          child.kill("SIGKILL");
        }, LAYOUT_LIMITS.terminationGraceMilliseconds);
        killTimer.unref();
      };
      const onAbort = (): void => {
        if (options.signal !== undefined) {
          terminate(abortReason(options.signal));
        }
      };
      const processTimer = setTimeout(() => {
        terminate(new LayoutOperationError("layout-timeout"));
      }, LAYOUT_LIMITS.processMilliseconds);
      processTimer.unref();

      child.stdout.on("data", (chunk: Buffer | string) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        stdoutBytes += buffer.byteLength;
        if (stdoutBytes > LAYOUT_LIMITS.stdoutBytes) {
          terminate(new LayoutOperationError("layout-failed"));
          return;
        }
        stdoutChunks.push(buffer);
      });
      child.stderr.on("data", (chunk: Buffer | string) => {
        stderrBytes += Buffer.byteLength(chunk);
        if (stderrBytes > LAYOUT_LIMITS.stderrBytes) {
          terminate(new LayoutOperationError("layout-failed"));
        }
      });
      child.stdout.on("error", () => {
        terminate(new LayoutOperationError("layout-failed"));
      });
      child.stderr.on("error", () => {
        terminate(new LayoutOperationError("layout-failed"));
      });
      child.stdin.on("error", () => {
        if (terminalError === undefined) {
          terminate(new LayoutOperationError("layout-failed"));
        }
      });
      child.once("error", (error) => {
        terminate(processError(error));
      });
      child.once("close", (code) => {
        clearTimeout(processTimer);
        if (killTimer !== undefined) {
          clearTimeout(killTimer);
        }
        options.signal?.removeEventListener("abort", onAbort);
        if (terminalError !== undefined) {
          reject(terminalError);
          return;
        }
        if (code !== 0) {
          reject(new LayoutOperationError("layout-failed"));
          return;
        }
        try {
          resolve(
            new TextDecoder("utf-8", { fatal: true }).decode(
              Buffer.concat(stdoutChunks, stdoutBytes),
            ),
          );
        } catch {
          reject(new LayoutOperationError("layout-failed"));
        }
      });

      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.signal?.aborted === true) {
        onAbort();
      } else {
        child.stdin.end(dot, "utf8");
      }
    });
  } finally {
    await rm(workspace, { force: true, recursive: true });
  }
}

type ScheduledWork<T> = (signal: AbortSignal) => Promise<T>;

interface QueueEntry<T> {
  readonly work: ScheduledWork<T>;
  readonly signal: AbortSignal;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
  onAbort?: () => void;
  started: boolean;
}

export class LayoutScheduler {
  private active = 0;
  private readonly queue: QueueEntry<unknown>[] = [];

  constructor(
    private readonly concurrency: number = LAYOUT_LIMITS.concurrentProcesses,
    private readonly queueLimit: number = LAYOUT_LIMITS.queuedRequests,
  ) {
    if (!Number.isInteger(concurrency) || concurrency < 1 || !Number.isInteger(queueLimit) || queueLimit < 0) {
      throw new TypeError("Invalid layout scheduler limits.");
    }
  }

  schedule<T>(work: ScheduledWork<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
      return Promise.reject(abortReason(signal));
    }
    if (this.active >= this.concurrency && this.queue.length >= this.queueLimit) {
      return Promise.reject(new LayoutOperationError("layout-busy"));
    }

    return new Promise<T>((resolve, reject) => {
      const entry: QueueEntry<T> = {
        work,
        signal,
        resolve,
        reject,
        started: false,
      };
      entry.onAbort = () => {
        if (entry.started) {
          return;
        }
        const index = this.queue.indexOf(entry as QueueEntry<unknown>);
        if (index >= 0) {
          this.queue.splice(index, 1);
        }
        signal.removeEventListener("abort", entry.onAbort as () => void);
        reject(abortReason(signal));
      };
      signal.addEventListener("abort", entry.onAbort, { once: true });

      if (this.active < this.concurrency) {
        this.start(entry);
      } else {
        this.queue.push(entry as QueueEntry<unknown>);
      }
    });
  }

  private start<T>(entry: QueueEntry<T>): void {
    entry.started = true;
    this.active += 1;
    if (entry.onAbort !== undefined) {
      entry.signal.removeEventListener("abort", entry.onAbort);
    }
    void entry
      .work(entry.signal)
      .then(entry.resolve, entry.reject)
      .finally(() => {
        this.active -= 1;
        this.pump();
      });
  }

  private pump(): void {
    while (this.active < this.concurrency) {
      const entry = this.queue.shift();
      if (entry === undefined) {
        return;
      }
      if (entry.signal.aborted) {
        if (entry.onAbort !== undefined) {
          entry.signal.removeEventListener("abort", entry.onAbort);
        }
        entry.reject(abortReason(entry.signal));
        continue;
      }
      this.start(entry);
    }
  }
}

export type GraphvizExecutor = (
  dot: string,
  options: GraphvizExecutionOptions,
) => Promise<string>;

export interface LayoutServiceOptions {
  readonly execute?: GraphvizExecutor;
  readonly scheduler?: LayoutScheduler;
}

function forwardAbort(source: AbortSignal, target: AbortController): () => void {
  const forward = (): void => {
    target.abort(abortReason(source));
  };
  if (source.aborted) {
    forward();
    return () => undefined;
  }
  source.addEventListener("abort", forward, { once: true });
  return () => source.removeEventListener("abort", forward);
}

export class LayoutService {
  private readonly execute: GraphvizExecutor;
  private readonly scheduler: LayoutScheduler;

  constructor(options: LayoutServiceOptions = {}) {
    this.execute = options.execute ?? executeGraphviz;
    this.scheduler = options.scheduler ?? new LayoutScheduler();
  }

  async layout(value: unknown, externalSignal?: AbortSignal): Promise<LayoutSuccessResponse> {
    const controller = new AbortController();
    const stopForwarding =
      externalSignal === undefined
        ? () => undefined
        : forwardAbort(externalSignal, controller);
    const requestTimer = setTimeout(() => {
      controller.abort(new LayoutOperationError("layout-timeout"));
    }, LAYOUT_LIMITS.requestMilliseconds);
    requestTimer.unref();

    try {
      if (controller.signal.aborted) {
        throw abortReason(controller.signal);
      }
      const request = parseLayoutRequest(value);
      return await this.scheduler.schedule(async (signal) => {
        const plan = createLayoutPlan(request.net, request.direction);
        const dot = generateDot(plan);
        const output = await this.execute(dot, { signal });
        const geometry = normalizeGraphvizOutput(output, plan);
        return {
          ok: true,
          requestId: request.requestId,
          revision: request.revision,
          geometry,
        };
      }, controller.signal);
    } finally {
      clearTimeout(requestTimer);
      stopForwarding();
    }
  }
}

export async function verifyGraphvizReady(): Promise<void> {
  const workspace = await mkdtemp(join(tmpdir(), "velocitron-layout-ready-"));
  try {
    await new Promise<void>((resolve, reject) => {
      execFile(
        GRAPHVIZ_EXECUTABLE,
        ["-V"],
        {
          cwd: workspace,
          encoding: "utf8",
          env: GRAPHVIZ_ENVIRONMENT,
          killSignal: "SIGKILL",
          maxBuffer: LAYOUT_LIMITS.stderrBytes,
          shell: false,
          timeout: LAYOUT_LIMITS.processMilliseconds,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (
            error !== null ||
            !`${stdout}${stderr}`.includes(
              `graphviz version ${PINNED_GRAPHVIZ_VERSION} `,
            )
          ) {
            reject(new LayoutOperationError("layout-unavailable"));
            return;
          }
          resolve();
        },
      );
    });
  } finally {
    await rm(workspace, { force: true, recursive: true });
  }

  try {
    const net = parseNet({
      name: "readiness",
      places: [{ name: "ready", accepts: ["token"] }],
      transitions: [],
      arcs: [],
    });
    const plan = createLayoutPlan(net, "TB");
    const output = await executeGraphviz(generateDot(plan));
    normalizeGraphvizOutput(output, plan);
  } catch {
    throw new LayoutOperationError("layout-unavailable");
  }
}
