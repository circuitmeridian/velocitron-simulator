import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod/v4";

import {
  BUILD_STATUSES,
  LIVE_SOURCE_LIMITS,
  LiveSourceHub,
  LiveSourceHubError,
  assertLiveSource,
  type LiveSourceSnapshot,
  type LiveSourceVersion,
} from "./live-source-hub.js";
import {
  hasIdentityContentEncoding,
  HttpJsonBodyError,
  isJsonContentType,
  readBoundedJsonBody,
  sendJson,
} from "./http-json.js";

const identifierSchema = z.string()
  .min(1)
  .max(LIVE_SOURCE_LIMITS.identifierCharacters)
  .regex(/^[^\u0000-\u001f\u007f]+$/u);
const versionSchema = z.strictObject({
  sessionId: identifierSchema,
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
});
const listedSessionSchema = z.strictObject({
  sourceId: identifierSchema,
  utf8Bytes: z.number().int().nonnegative().max(LIVE_SOURCE_LIMITS.sourceBytes),
  buildStatus: z.enum(BUILD_STATUSES),
  version: versionSchema,
});
const snapshotSchema = listedSessionSchema.extend({ source: z.string() });
const replacementSchema = snapshotSchema.extend({
  status: z.enum(["applied", "unchanged"]),
});

export interface McpConfiguration {
  readonly enabled: boolean;
  readonly token?: string;
}

export type McpRoute = (
  request: IncomingMessage,
  response: ServerResponse,
) => Promise<boolean>;

function isStrictUtf8String(value: string): boolean {
  return Buffer.from(value, "utf8").toString("utf8") === value;
}

export function resolveMcpConfiguration(
  token: string | undefined,
): McpConfiguration {
  if (token === undefined) {
    return { enabled: false };
  }
  if (!isStrictUtf8String(token) || Buffer.byteLength(token, "utf8") < 32) {
    throw new Error("VELOCITRON_MCP_TOKEN must be strict UTF-8 and at least 32 bytes.");
  }
  return { enabled: true, token };
}

function loopbackUrl(value: string, includeScheme: boolean): URL | undefined {
  try {
    const url = new URL(includeScheme ? value : `http://${value}`);
    if (includeScheme && url.protocol !== "http:" && url.protocol !== "https:") {
      return undefined;
    }
    return url;
  } catch {
    return undefined;
  }
}

function isLoopbackUrl(url: URL): boolean {
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  if (hostname === "localhost" || hostname === "::1") {
    return true;
  }
  if (hostname.startsWith("::ffff:")) {
    return hostname.slice("::ffff:".length).startsWith("127.");
  }
  const octets = hostname.split(".");
  return octets.length === 4 && octets.every((octet) => /^(0|[1-9]\d{0,2})$/u.test(octet)) &&
    Number(octets[0]) === 127 && octets.slice(1).every((octet) => Number(octet) <= 255);
}

export function isLoopbackHost(value: string): boolean {
  if (value.toLowerCase() === "::1") {
    return true;
  }
  const url = loopbackUrl(value, false);
  return url !== undefined && url.username === "" && url.password === "" &&
    isLoopbackUrl(url);
}

export function isLoopbackRequest(request: IncomingMessage): boolean {
  const host = request.headers.host;
  if (host === undefined || !isLoopbackHost(host)) {
    return false;
  }
  const origin = request.headers.origin;
  if (origin === undefined) {
    return true;
  }
  const originUrl = loopbackUrl(origin, true);
  return originUrl !== undefined && originUrl.username === "" &&
    originUrl.password === "" && isLoopbackUrl(originUrl);
}

export function isSameOriginLoopbackRequest(request: IncomingMessage): boolean {
  const host = request.headers.host;
  const origin = request.headers.origin;
  if (host === undefined || origin === undefined || !isLoopbackHost(host)) {
    return false;
  }
  const originUrl = loopbackUrl(origin, true);
  return originUrl !== undefined && originUrl.username === "" &&
    originUrl.password === "" && isLoopbackUrl(originUrl) &&
    originUrl.host.toLowerCase() === host.toLowerCase();
}

export function assertProductionMcpHost(
  host: string,
  configuration: McpConfiguration,
): void {
  if (configuration.enabled && !isLoopbackHost(host)) {
    throw new Error("MCP requires a loopback HOST.");
  }
}

function bearerMatches(request: IncomingMessage, token: string): boolean {
  const authorization = request.headers.authorization;
  if (authorization === undefined || !authorization.startsWith("Bearer ")) {
    return false;
  }
  const supplied = Buffer.from(authorization.slice("Bearer ".length), "utf8");
  const expected = Buffer.from(token, "utf8");
  return supplied.byteLength === expected.byteLength && timingSafeEqual(supplied, expected);
}

function snapshotValue(snapshot: LiveSourceSnapshot): Record<string, unknown> {
  return {
    sourceId: snapshot.sourceId,
    source: snapshot.source,
    utf8Bytes: snapshot.utf8Bytes,
    buildStatus: snapshot.buildStatus,
    version: snapshot.version,
  };
}

function successResult(value: Record<string, unknown>): {
  content: { type: "text"; text: string }[];
  structuredContent: Record<string, unknown>;
} {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
  };
}

function hubErrorValue(error: unknown): Record<string, unknown> {
  let kind = "internal";
  let message = "The operation failed.";
  let currentVersion: LiveSourceVersion | undefined;

  if (error instanceof LiveSourceHubError) {
    currentVersion = error.currentVersion;
    switch (error.kind) {
      case "command-timeout":
        kind = "command-timeout";
        message = "The simulator page did not acknowledge the operation in time.";
        break;
      case "conflict":
      case "invalid-snapshot":
      case "superseded":
        kind = "stale-source-version";
        message = "The live source changed. Read it again before retrying.";
        break;
      case "no-session":
        kind = "unknown-session";
        message = "The simulator session is not available.";
        break;
      case "poll-active":
      case "queue-full":
        kind = "simulator-busy";
        message = "The simulator session is busy.";
        break;
      case "source-limit":
        kind = "source-limit";
        message = "The source exceeds the 262144-byte UTF-8 limit.";
        break;
      case "closed":
      case "unavailable":
        kind = "simulator-disconnected";
        message = "The live source service is unavailable.";
        break;
    }
  }

  const body: Record<string, unknown> = {
    ok: false,
    error: { kind, message },
  };
  if (currentVersion !== undefined) {
    body.currentVersion = currentVersion;
  }
  return body;
}

function toolError(error: unknown): {
  content: { type: "text"; text: string }[];
  isError: true;
} {
  return {
    content: [{ type: "text", text: JSON.stringify(hubErrorValue(error)) }],
    isError: true,
  };
}

function resourceError(error: unknown): McpError {
  const value = hubErrorValue(error);
  const nested = value.error as { readonly message?: unknown } | undefined;
  const message = typeof nested?.message === "string"
    ? nested.message
    : "The operation failed.";
  return new McpError(ErrorCode.InvalidParams, message);
}

export function createLiveSourceMcpServer(hub: LiveSourceHub): McpServer {
  const server = new McpServer({
    name: "velocitron-live-simulator",
    version: "1.0.0",
  });

  server.registerTool(
    "list_simulator_sessions",
    {
      description: "List live browser simulator page sessions. Call this before reading source when no sessionId is known.",
      inputSchema: z.strictObject({}),
      outputSchema: z.strictObject({ sessions: z.array(listedSessionSchema) }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        return successResult({ sessions: hub.listSessions() });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "read_petrinet_source",
    {
      description: "Read the exact current .petrinet source from a live browser page. This always makes a fresh browser round trip.",
      inputSchema: z.strictObject({ sessionId: identifierSchema }),
      outputSchema: snapshotSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ sessionId }, extra) => {
      try {
        return successResult(snapshotValue(await hub.readFresh(sessionId, extra.signal)));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "replace_petrinet_source",
    {
      description: "Replace the complete current .petrinet source in a live browser page. Call read_petrinet_source first and pass its exact version.",
      inputSchema: z.strictObject({
        sessionId: identifierSchema,
        expectedVersion: versionSchema,
        source: z.string(),
      }),
      outputSchema: replacementSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ sessionId, expectedVersion, source }, extra) => {
      try {
        assertLiveSource(source);
        const previousVersion = expectedVersion as LiveSourceVersion;
        const snapshot = await hub.replaceSource(
          sessionId,
          previousVersion,
          source,
          extra.signal,
        );
        return successResult({
          ...snapshotValue(snapshot),
          status: snapshot.version.revision === previousVersion.revision
            ? "unchanged"
            : "applied",
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerResource(
    "live-petrinet-source",
    new ResourceTemplate("velocitron://simulator/{sessionId}/source", {
      list: async () => ({
        resources: hub.listSessions().map((session) => ({
          uri: `velocitron://simulator/${encodeURIComponent(session.version.sessionId)}/source`,
          name: `Simulator source ${session.version.sessionId}`,
          description: "Exact live .petrinet source text.",
          mimeType: "text/plain; charset=utf-8",
        })),
      }),
    }),
    {
      description: "Exact live .petrinet source text.",
      mimeType: "text/plain; charset=utf-8",
    },
    async (uri, variables, extra) => {
      try {
        const sessionId = variables.sessionId;
        if (typeof sessionId !== "string") {
          throw new LiveSourceHubError("no-session");
        }
        const snapshot = await hub.readFresh(sessionId, extra.signal);
        return {
          contents: [{
            uri: uri.toString(),
            mimeType: "text/plain; charset=utf-8",
            text: snapshot.source,
          }],
        };
      } catch (error) {
        throw resourceError(error);
      }
    },
  );

  return server;
}

function sendMcpHttpError(
  response: ServerResponse,
  status: number,
  error: string,
  extraHeaders: Readonly<Record<string, string>> = {},
  request?: IncomingMessage,
): void {
  sendJson(
    response,
    status,
    { error },
    extraHeaders,
    extraHeaders.Connection === "close" && request !== undefined
      ? () => request.socket.end()
      : undefined,
  );
}

export function createMcpRoute(
  hub: LiveSourceHub,
  configuration: McpConfiguration,
): McpRoute {
  return async (request, response): Promise<boolean> => {
    let pathname: string;
    try {
      pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    } catch {
      return false;
    }
    if (pathname !== "/mcp") {
      return false;
    }
    if (!configuration.enabled || configuration.token === undefined) {
      sendMcpHttpError(response, 404, "not_found");
      return true;
    }
    response.setHeader("Cache-Control", "no-store");
    if (!isLoopbackRequest(request)) {
      sendMcpHttpError(response, 403, "forbidden");
      return true;
    }
    if (!bearerMatches(request, configuration.token)) {
      sendMcpHttpError(
        response,
        401,
        "unauthorized",
        { "WWW-Authenticate": "Bearer" },
      );
      return true;
    }
    if (request.method !== "POST") {
      sendMcpHttpError(
        response,
        405,
        "method_not_allowed",
        { Allow: "POST" },
      );
      return true;
    }
    if (
      !isJsonContentType(request.headers["content-type"]) ||
      !hasIdentityContentEncoding(request.headers["content-encoding"])
    ) {
      sendMcpHttpError(
        response,
        400,
        "invalid_request",
        { Connection: "close" },
        request,
      );
      request.socket.destroySoon();
      return true;
    }

    const controller = new AbortController();
    let bodyTimedOut = false;
    const bodyTimer = setTimeout(() => {
      bodyTimedOut = true;
      controller.abort();
    }, LIVE_SOURCE_LIMITS.bodyMilliseconds);
    bodyTimer.unref();
    let transport: StreamableHTTPServerTransport | undefined;
    let server: McpServer | undefined;
    const onRequestAborted = (): void => controller.abort();
    const onResponseClosed = (): void => {
      if (!response.writableEnded) {
        controller.abort();
        void transport?.close();
      }
    };
    request.once("aborted", onRequestAborted);
    response.once("close", onResponseClosed);
    try {
      const body = await readBoundedJsonBody(
        request,
        controller.signal,
        LIVE_SOURCE_LIMITS.requestBodyBytes,
      );
      clearTimeout(bodyTimer);
      server = createLiveSourceMcpServer(hub);
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: false,
      });
      await server.connect(transport);
      await transport.handleRequest(request, response, body);
    } catch (error) {
      if (bodyTimedOut) {
        sendMcpHttpError(
          response,
          408,
          "request_timeout",
          { Connection: "close" },
          request,
        );
        return true;
      }
      if (controller.signal.aborted) {
        return true;
      }
      if (error instanceof HttpJsonBodyError) {
        sendMcpHttpError(
          response,
          error.kind === "too-large" ? 413 : 400,
          error.kind === "too-large" ? "request_too_large" : "invalid_request",
          error.kind === "too-large" ? { Connection: "close" } : {},
          request,
        );
      } else if (!response.headersSent) {
        sendJson(response, 500, {
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    } finally {
      clearTimeout(bodyTimer);
      request.removeListener("aborted", onRequestAborted);
      response.removeListener("close", onResponseClosed);
      await transport?.close().catch(() => undefined);
      await server?.close().catch(() => undefined);
    }
    return true;
  };
}
