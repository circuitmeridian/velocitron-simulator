import type { IncomingMessage, ServerResponse } from "node:http";

import * as z from "zod/v4";

import {
  hasIdentityContentEncoding,
  HttpJsonBodyError,
  isJsonContentType,
  readBoundedJsonBody,
  sendJson,
} from "./http-json.js";
import { LIVE_SOURCE_LIMITS } from "./live-source-hub.js";
import {
  WorkspaceHub,
  WorkspaceHubError,
  type WorkspacePollResult,
} from "./workspace-hub.js";

const WORKSPACE_PREFIX = "/api/workspace/";

function hasNoControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return false;
    }
  }
  return true;
}

const pathSchema = z.string()
  .min(1)
  .max(1_024)
  .refine(hasNoControlCharacters);
const readRequestSchema = z.strictObject({ path: pathSchema });
const saveRequestSchema = z.strictObject({
  path: pathSchema,
  source: z.string(),
});
const eventsRequestSchema = z.strictObject({
  cursor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});

export type WorkspaceRoute = (
  request: IncomingMessage,
  response: ServerResponse,
) => Promise<boolean>;

function workspaceError(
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

function hubErrorResponse(response: ServerResponse, error: WorkspaceHubError): void {
  switch (error.kind) {
    case "invalid-path":
      workspaceError(response, 400, "invalid-path");
      return;
    case "file-missing":
      workspaceError(response, 404, "file-missing");
      return;
    case "source-limit":
      workspaceError(response, 413, "file-too-large");
      return;
    case "too-large":
      workspaceError(response, 500, "workspace-too-large");
      return;
    case "closed":
      workspaceError(response, 503, "unavailable");
      return;
  }
}

export function createWorkspaceRoute(hub: WorkspaceHub | null): WorkspaceRoute {
  return async (request, response): Promise<boolean> => {
    let pathname: string;
    try {
      pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    } catch {
      return false;
    }
    if (!pathname.startsWith(WORKSPACE_PREFIX)) {
      return false;
    }

    if (pathname === "/api/workspace/config") {
      if (request.method !== "GET") {
        workspaceError(response, 405, "method-not-allowed", { Allow: "GET" });
        return true;
      }
      sendJson(response, 200, { enabled: hub !== null });
      return true;
    }

    const isFiles = pathname === "/api/workspace/files";
    const isRead = pathname === "/api/workspace/read";
    const isSave = pathname === "/api/workspace/save";
    const isEvents = pathname === "/api/workspace/events";
    if (!isFiles && !isRead && !isSave && !isEvents) {
      return false;
    }
    if (hub === null) {
      workspaceError(response, 404, "not-found");
      return true;
    }

    if (isFiles) {
      if (request.method !== "GET") {
        workspaceError(response, 405, "method-not-allowed", { Allow: "GET" });
        return true;
      }
      try {
        sendJson(response, 200, await hub.listFiles());
      } catch (error) {
        if (error instanceof WorkspaceHubError) {
          hubErrorResponse(response, error);
        } else {
          workspaceError(response, 500, "internal-error");
        }
      }
      return true;
    }

    if (request.method !== "POST") {
      workspaceError(response, 405, "method-not-allowed", { Allow: "POST" });
      return true;
    }
    if (
      !isJsonContentType(request.headers["content-type"]) ||
      !hasIdentityContentEncoding(request.headers["content-encoding"])
    ) {
      workspaceError(
        response,
        400,
        "invalid-request",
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
    const onRequestAborted = (): void => controller.abort();
    const onResponseClosed = (): void => {
      if (!response.writableEnded) {
        controller.abort();
      }
    };
    request.once("aborted", onRequestAborted);
    response.once("close", onResponseClosed);

    try {
      const value = await readBoundedJsonBody(
        request,
        controller.signal,
        LIVE_SOURCE_LIMITS.requestBodyBytes,
      );
      clearTimeout(bodyTimer);

      if (isRead) {
        const parsed = readRequestSchema.safeParse(value);
        if (!parsed.success) {
          throw new HttpJsonBodyError("invalid");
        }
        sendJson(response, 200, await hub.readFile(parsed.data.path));
      } else if (isSave) {
        const parsed = saveRequestSchema.safeParse(value);
        if (!parsed.success) {
          throw new HttpJsonBodyError("invalid");
        }
        sendJson(response, 200, await hub.saveFile(parsed.data.path, parsed.data.source));
      } else {
        const parsed = eventsRequestSchema.safeParse(value);
        if (!parsed.success) {
          throw new HttpJsonBodyError("invalid");
        }
        const result: WorkspacePollResult = await hub.poll(
          parsed.data.cursor,
          controller.signal,
        );
        sendJson(response, 200, result);
      }
    } catch (error) {
      if (bodyTimedOut) {
        workspaceError(
          response,
          408,
          "request-timeout",
          { Connection: "close" },
          request,
        );
        return true;
      }
      if (controller.signal.aborted) {
        return true;
      }
      if (error instanceof HttpJsonBodyError) {
        const tooLarge = error.kind === "too-large";
        workspaceError(
          response,
          tooLarge ? 413 : 400,
          tooLarge ? "request-too-large" : "invalid-request",
          tooLarge ? { Connection: "close" } : {},
          request,
        );
        if (tooLarge) {
          request.socket.destroySoon();
        }
        return true;
      }
      if (error instanceof WorkspaceHubError) {
        hubErrorResponse(response, error);
        return true;
      }
      workspaceError(response, 500, "internal-error");
    } finally {
      clearTimeout(bodyTimer);
      request.removeListener("aborted", onRequestAborted);
      response.removeListener("close", onResponseClosed);
    }
    return true;
  };
}
