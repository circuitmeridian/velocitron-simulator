import type { IncomingMessage, ServerResponse } from "node:http";

import * as z from "zod/v4";

import {
  BUILD_STATUSES,
  LIVE_SOURCE_LIMITS,
  LiveSourceHub,
  LiveSourceHubError,
  assertLiveSource,
  type SourceControlPollRequest,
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
const completionSchema = z.strictObject({
  commandId: identifierSchema,
  status: z.enum(["applied", "unchanged", "conflict", "superseded"]),
});
const disconnectRequestSchema = z.strictObject({
  sessionId: identifierSchema,
});
const pollRequestSchema = z.strictObject({
  sessionId: identifierSchema,
  sourceId: identifierSchema,
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  source: z.string(),
  buildStatus: z.enum(BUILD_STATUSES),
  completion: completionSchema.optional(),
});

export type SourceControlRoute = (
  request: IncomingMessage,
  response: ServerResponse,
) => Promise<boolean>;

function sourceControlError(
  response: ServerResponse,
  status: number,
  kind: string,
  message: string,
  closeConnection = false,
  request?: IncomingMessage,
): void {
  sendJson(
    response,
    status,
    { ok: false, error: { kind, message } },
    closeConnection ? { Connection: "close" } : {},
    closeConnection && request !== undefined
      ? () => request.socket.end()
      : undefined,
  );
}

export function createSourceControlRoute(
  hub: LiveSourceHub,
  enabled: boolean,
): SourceControlRoute {
  return async (request, response): Promise<boolean> => {
    let pathname: string;
    try {
      pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    } catch {
      return false;
    }

    if (pathname === "/api/source-control/config") {
      if (request.method !== "GET") {
        sendJson(
          response,
          405,
          {
            ok: false,
            error: { kind: "method-not-allowed", message: "Method not allowed." },
          },
          { Allow: "GET" },
        );
        return true;
      }
      sendJson(response, 200, { enabled });
      return true;
    }
    if (
      pathname !== "/api/source-control/poll" &&
      pathname !== "/api/source-control/disconnect"
    ) {
      return false;
    }
    if (!enabled) {
      sourceControlError(response, 404, "not-found", "Not found.");
      return true;
    }
    if (request.method !== "POST") {
      sendJson(
        response,
        405,
        {
          ok: false,
          error: { kind: "method-not-allowed", message: "Method not allowed." },
        },
        { Allow: "POST" },
      );
      return true;
    }
    if (
      !isJsonContentType(request.headers["content-type"]) ||
      !hasIdentityContentEncoding(request.headers["content-encoding"])
    ) {
      sourceControlError(
        response,
        400,
        "invalid-request",
        "Invalid source-control request.",
        true,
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

    let readingBody = true;
    try {
      const value = await readBoundedJsonBody(
        request,
        controller.signal,
        LIVE_SOURCE_LIMITS.requestBodyBytes,
      );
      readingBody = false;
      clearTimeout(bodyTimer);
      if (pathname === "/api/source-control/disconnect") {
        const parsed = disconnectRequestSchema.safeParse(value);
        if (!parsed.success) {
          throw new HttpJsonBodyError("invalid");
        }
        hub.disconnect(parsed.data.sessionId);
        sendJson(response, 200, { ok: true });
        return true;
      }
      const parsed = pollRequestSchema.safeParse(value);
      if (!parsed.success) {
        throw new HttpJsonBodyError("invalid");
      }
      try {
        assertLiveSource(parsed.data.source);
      } catch (error) {
        if (error instanceof LiveSourceHubError && error.kind === "source-limit") {
          hub.disconnect(parsed.data.sessionId);
        }
        throw error;
      }
      const result = await hub.poll(
        parsed.data as SourceControlPollRequest,
        controller.signal,
      );
      sendJson(response, 200, result);
    } catch (error) {
      if (bodyTimedOut) {
        sourceControlError(
          response,
          408,
          "request-timeout",
          "The source-control request timed out.",
          true,
          request,
        );
        return true;
      }
      if (controller.signal.aborted) {
        return true;
      }
      if (error instanceof HttpJsonBodyError) {
        const tooLarge = error.kind === "too-large";
        sourceControlError(
          response,
          tooLarge ? 413 : 400,
          tooLarge ? "source-limit" : "invalid-request",
          tooLarge
            ? "The source-control request exceeds a resource limit."
            : "Invalid source-control request.",
          readingBody && tooLarge,
          request,
        );
        return true;
      }
      if (error instanceof LiveSourceHubError) {
        if (error.kind === "poll-active") {
          sendJson(response, 200, { ok: true, command: null });
          return true;
        }
        const status = error.kind === "source-limit"
          ? 413
          : error.kind === "unavailable"
            ? 503
            : 400;
        const kind = error.kind === "source-limit"
          ? "source-limit"
          : error.kind === "unavailable"
            ? "unavailable"
            : "invalid-request";
        sourceControlError(
          response,
          status,
          kind,
          kind === "source-limit"
            ? "The source exceeds a resource limit."
            : kind === "unavailable"
              ? "The source-control service is unavailable."
              : "Invalid source-control request.",
        );
        return true;
      }
      sourceControlError(
        response,
        500,
        "internal-error",
        "The source-control request failed.",
      );
    } finally {
      clearTimeout(bodyTimer);
      request.removeListener("aborted", onRequestAborted);
      response.removeListener("close", onResponseClosed);
    }
    return true;
  };
}
