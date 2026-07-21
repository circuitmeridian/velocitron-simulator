import type { Net } from "@velocitron/core";

export type LayoutDirection = "TB" | "LR" | "BT" | "RL";

export interface LayoutPoint {
  readonly x: number;
  readonly y: number;
}

export interface LayoutNodeGeometry {
  readonly id: string;
  readonly center: LayoutPoint;
  readonly size: {
    readonly width: number;
    readonly height: number;
  };
}

export interface LayoutArcGeometry {
  readonly id: string;
  readonly points: readonly LayoutPoint[];
}

export interface LayoutGeometry {
  readonly canvas: {
    readonly width: number;
    readonly height: number;
  };
  readonly nodes: readonly LayoutNodeGeometry[];
  readonly arcs: readonly LayoutArcGeometry[];
}

export type LayoutClientErrorKind =
  | "invalid-response"
  | "layout-limit"
  | "layout-busy"
  | "layout-unavailable"
  | "layout-timeout"
  | "layout-failed";

export class LayoutClientError extends Error {
  readonly kind: LayoutClientErrorKind;

  constructor(kind: LayoutClientErrorKind, message: string) {
    super(message);
    this.name = "LayoutClientError";
    this.kind = kind;
  }
}

export interface LayoutClientRequest {
  readonly revision: number;
  readonly net: Net;
  readonly signal: AbortSignal;
  readonly direction?: LayoutDirection;
}

export interface BrowserLayoutClientOptions {
  readonly endpoint?: string;
  readonly fetch?: typeof fetch;
  readonly requestBodyBytes?: number;
  readonly responseBodyBytes?: number;
}

const DEFAULT_REQUEST_BODY_BYTES = 512 * 1024;
const DEFAULT_RESPONSE_BODY_BYTES = 8 * 1024 * 1024;
const MAX_NODES = 500;
const MAX_ARCS = 2_000;
const MAX_CANVAS_CSS_PIXELS = 32_768;
const MAX_RESPONSE_CHUNKS = 8_192;
const MAX_ROUTE_POINTS = 10_000;
const MAX_TOTAL_ROUTE_POINTS = 32_768;
const SERVER_ERROR_KINDS: Readonly<Record<string, true>> = Object.freeze({
  "layout-limit": true,
  "layout-busy": true,
  "layout-unavailable": true,
  "layout-timeout": true,
  "layout-failed": true,
});

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function positiveBoundedNumber(value: unknown): value is number {
  return finiteNumber(value) && value > 0 && value <= MAX_CANVAS_CSS_PIXELS;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}


function parsePoint(value: unknown, canvas: { readonly width: number; readonly height: number }): LayoutPoint {
  if (
    !isRecord(value) ||
    !exactKeys(value, ["x", "y"]) ||
    !finiteNumber(value.x) ||
    !finiteNumber(value.y) ||
    value.x < 0 ||
    value.x > canvas.width ||
    value.y < 0 ||
    value.y > canvas.height
  ) {
    throw new LayoutClientError("invalid-response", "Layout response contains an invalid point.");
  }
  return Object.freeze({ x: value.x, y: value.y });
}

function parseGeometry(value: unknown, net: Net): LayoutGeometry {
  if (!isRecord(value) || !exactKeys(value, ["canvas", "nodes", "arcs"])) {
    throw new LayoutClientError("invalid-response", "Layout response geometry has an invalid shape.");
  }
  if (
    !isRecord(value.canvas) ||
    !exactKeys(value.canvas, ["width", "height"]) ||
    !positiveBoundedNumber(value.canvas.width) ||
    !positiveBoundedNumber(value.canvas.height) ||
    !Array.isArray(value.nodes) ||
    value.nodes.length !== net.places.length + net.transitions.length ||
    value.nodes.length > MAX_NODES ||
    !Array.isArray(value.arcs) ||
    value.arcs.length !== net.arcs.length ||
    value.arcs.length > MAX_ARCS
  ) {
    throw new LayoutClientError("invalid-response", "Layout response geometry does not match the requested net.");
  }

  const canvas = Object.freeze({ width: value.canvas.width, height: value.canvas.height });
  const expectedNodeIds = [
    ...net.places.map((place) => nodeGeometryId("place", place.name)),
    ...net.transitions.map((transition) => nodeGeometryId("transition", transition.name)),
  ];
  const nodes = value.nodes.map((item, index): LayoutNodeGeometry => {
    if (
      !isRecord(item) ||
      !exactKeys(item, ["id", "center", "size"]) ||
      item.id !== expectedNodeIds[index] ||
      !isRecord(item.size) ||
      !exactKeys(item.size, ["width", "height"]) ||
      !positiveBoundedNumber(item.size.width) ||
      !positiveBoundedNumber(item.size.height)
    ) {
      throw new LayoutClientError("invalid-response", "Layout response contains an invalid node.");
    }
    const center = parsePoint(item.center, canvas);
    if (
      center.x - item.size.width / 2 < 0 ||
      center.x + item.size.width / 2 > canvas.width ||
      center.y - item.size.height / 2 < 0 ||
      center.y + item.size.height / 2 > canvas.height
    ) {
      throw new LayoutClientError("invalid-response", "Layout response contains an invalid node.");
    }
    return Object.freeze({
      id: item.id,
      center,
      size: Object.freeze({ width: item.size.width, height: item.size.height }),
    });
  });
  let totalRoutePoints = 0;
  const arcs = value.arcs.map((item, index): LayoutArcGeometry => {
    if (
      !isRecord(item) ||
      !exactKeys(item, ["id", "points"]) ||
      item.id !== arcGeometryId(net, index) ||
      !Array.isArray(item.points) ||
      item.points.length < 2 ||
      item.points.length > MAX_ROUTE_POINTS
    ) {
      throw new LayoutClientError("invalid-response", "Layout response contains an invalid arc.");
    }
    totalRoutePoints += item.points.length;
    if (totalRoutePoints > MAX_TOTAL_ROUTE_POINTS) {
      throw new LayoutClientError("invalid-response", "Layout response contains too many route points.");
    }
    return Object.freeze({
      id: item.id,
      points: Object.freeze(item.points.map((item) => parsePoint(item, canvas))),
    });
  });

  return Object.freeze({
    canvas,
    nodes: Object.freeze(nodes),
    arcs: Object.freeze(arcs),
  });
}

async function readBoundedJson(response: Response, maximumBytes: number): Promise<unknown> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null) {
    const parsed = Number(declaredLength);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > maximumBytes) {
      throw new LayoutClientError("invalid-response", "Layout response body exceeds the browser limit.");
    }
  }

  if (response.body === null) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maximumBytes) {
      throw new LayoutClientError("invalid-response", "Layout response body exceeds the browser limit.");
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new LayoutClientError("invalid-response", "Layout response body is not valid JSON.");
    }
  }

  const reader = response.body.getReader();
  const body = new Uint8Array(maximumBytes);
  let total = 0;
  let chunks = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      chunks += 1;
      if (
        result.value.byteLength === 0 ||
        chunks > MAX_RESPONSE_CHUNKS ||
        total + result.value.byteLength > maximumBytes
      ) {
        await reader.cancel();
        throw new LayoutClientError(
          "invalid-response",
          result.value.byteLength === 0
            ? "Layout response stream made no progress."
            : chunks > MAX_RESPONSE_CHUNKS
              ? "Layout response stream contains too many chunks."
              : "Layout response body exceeds the browser limit.",
        );
      }
      body.set(result.value, total);
      total += result.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(
      body.subarray(0, total),
    );
  } catch {
    throw new LayoutClientError("invalid-response", "Layout response body is not valid UTF-8.");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new LayoutClientError("invalid-response", "Layout response body is not valid JSON.");
  }
}

function encodeIdentityPart(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/gu, "");
}

export function nodeGeometryId(kind: "place" | "transition", name: string): string {
  return `${kind}:${encodeIdentityPart(name)}`;
}

type NetArc = Net["arcs"][number];

interface ArcFingerprint {
  readonly from: NetArc["from"];
  readonly to: NetArc["to"];
  readonly type: string;
  readonly mode: "consume" | "read" | "inhibit" | "produce";
}

function arcFingerprint(arc: NetArc): ArcFingerprint {
  const facts = arc.consume ?? arc.produce;
  return {
    from: arc.from,
    to: arc.to,
    type: facts.type,
    mode: arc.consume === undefined ? "produce" : arc.consume.mode,
  };
}

function endpointMatches(value: unknown, expected: NetArc["from"] | NetArc["to"]): boolean {
  if (!isRecord(value)) return false;
  if (expected.place !== undefined) {
    return exactKeys(value, ["place"]) && value.place === expected.place;
  }
  return exactKeys(value, ["transition"]) && value.transition === expected.transition;
}

function fingerprintMatches(value: unknown, expected: ArcFingerprint): boolean {
  return (
    isRecord(value) &&
    exactKeys(value, ["from", "to", "type", "mode"]) &&
    endpointMatches(value.from, expected.from) &&
    endpointMatches(value.to, expected.to) &&
    value.type === expected.type &&
    value.mode === expected.mode
  );
}

export function validatedArcHandle(net: Net, index: number): string | null {
  const arc = net.arcs[index];
  if (arc === undefined) throw new RangeError(`Unknown arc index ${index}.`);
  const envelope = net.annotations?.["petrinet.dsl/v1"];
  if (!isRecord(envelope) || !isRecord(envelope.arcHandles)) return null;

  let matched: string | null = null;
  const fingerprint = arcFingerprint(arc);
  for (const [handle, value] of Object.entries(envelope.arcHandles)) {
    if (
      !isRecord(value) ||
      !exactKeys(value, ["index", "fingerprint"]) ||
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

export class BrowserLayoutClient {
  readonly #endpoint: string;
  readonly #fetch: typeof fetch;
  readonly #requestBodyBytes: number;
  readonly #responseBodyBytes: number;
  #sequence = 0;

  constructor(options: BrowserLayoutClientOptions = {}) {
    this.#endpoint = options.endpoint ?? "/api/layout";
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    const requestBodyBytes = options.requestBodyBytes ?? DEFAULT_REQUEST_BODY_BYTES;
    const responseBodyBytes = options.responseBodyBytes ?? DEFAULT_RESPONSE_BODY_BYTES;
    if (
      !Number.isSafeInteger(requestBodyBytes) ||
      requestBodyBytes <= 0 ||
      requestBodyBytes > DEFAULT_REQUEST_BODY_BYTES ||
      !Number.isSafeInteger(responseBodyBytes) ||
      responseBodyBytes <= 0 ||
      responseBodyBytes > DEFAULT_RESPONSE_BODY_BYTES
    ) {
      throw new RangeError("Layout client body limits must be positive safe integers within the server bounds.");
    }
    this.#requestBodyBytes = requestBodyBytes;
    this.#responseBodyBytes = responseBodyBytes;
  }

  async request(request: LayoutClientRequest): Promise<LayoutGeometry> {
    if (!Number.isSafeInteger(request.revision) || request.revision < 0) {
      throw new RangeError("Layout revision must be a nonnegative safe integer.");
    }
    const requestId = `browser-${request.revision}-${this.#sequence}`;
    this.#sequence += 1;
    const body = JSON.stringify({
      requestId,
      revision: request.revision,
      direction: request.direction ?? "TB",
      net: request.net,
    });
    if (new TextEncoder().encode(body).byteLength > this.#requestBodyBytes) {
      throw new LayoutClientError("layout-limit", "Layout request body exceeds the browser limit.");
    }

    const response = await this.#fetch(this.#endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: request.signal,
    });
    const decoded = await readBoundedJson(response, this.#responseBodyBytes);
    if (!response.ok) {
      if (
        isRecord(decoded) &&
        exactKeys(decoded, ["ok", "error"]) &&
        decoded.ok === false &&
        isRecord(decoded.error) &&
        exactKeys(decoded.error, ["kind", "message"]) &&
        typeof decoded.error.kind === "string" &&
        typeof decoded.error.message === "string" &&
        Object.hasOwn(SERVER_ERROR_KINDS, decoded.error.kind)
      ) {
        throw new LayoutClientError(decoded.error.kind as LayoutClientErrorKind, decoded.error.message);
      }
      throw new LayoutClientError("invalid-response", `Layout endpoint returned HTTP ${response.status} with an invalid error body.`);
    }
    if (
      !isRecord(decoded) ||
      !exactKeys(decoded, ["ok", "requestId", "revision", "geometry"]) ||
      decoded.ok !== true ||
      decoded.requestId !== requestId ||
      decoded.revision !== request.revision
    ) {
      throw new LayoutClientError("invalid-response", "Layout endpoint returned a mismatched success response.");
    }
    return parseGeometry(decoded.geometry, request.net);
  }
}
