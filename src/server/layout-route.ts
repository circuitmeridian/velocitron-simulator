import type { IncomingMessage, ServerResponse } from "node:http";

import {
  LAYOUT_LIMITS,
  LayoutCancelledError,
  LayoutOperationError,
  LayoutService,
  toLayoutErrorResponse,
  type LayoutErrorKind,
} from "./layout.js";
import {
  HttpJsonBodyError,
  readBoundedJsonBody as readSharedBoundedJsonBody,
  sendJson,
} from "./http-json.js";

const STATUS_BY_ERROR_KIND: Readonly<Record<LayoutErrorKind, number>> = Object.freeze({
  "invalid-request": 400,
  "invalid-net": 400,
  "layout-limit": 413,
  "layout-busy": 503,
  "layout-unavailable": 503,
  "layout-timeout": 504,
  "layout-failed": 502,
});

function signalError(signal: AbortSignal): Error {
  return signal.reason instanceof LayoutOperationError ||
    signal.reason instanceof LayoutCancelledError
    ? signal.reason
    : new LayoutCancelledError();
}

export async function readBoundedJsonBody(
  request: IncomingMessage,
  signal: AbortSignal,
): Promise<unknown> {
  try {
    return await readSharedBoundedJsonBody(
      request,
      signal,
      LAYOUT_LIMITS.requestBodyBytes,
    );
  } catch (error) {
    if (signal.aborted) {
      throw signalError(signal);
    }
    if (error instanceof HttpJsonBodyError) {
      throw error.kind === "too-large"
        ? new LayoutOperationError("layout-limit")
        : error.kind === "invalid"
          ? new LayoutOperationError("invalid-request")
          : new LayoutCancelledError();
    }
    throw error;
  }
}

export type LayoutRoute = (
  request: IncomingMessage,
  response: ServerResponse,
) => Promise<boolean>;

export function createLayoutRoute(
  service: LayoutService = new LayoutService(),
): LayoutRoute {
  return async (request, response): Promise<boolean> => {
    let pathname: string;
    try {
      pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    } catch {
      return false;
    }
    if (pathname !== "/api/layout") {
      return false;
    }

    if (request.method !== "POST") {
      sendJson(
        response,
        405,
        toLayoutErrorResponse(new LayoutOperationError("invalid-request")),
        { Allow: "POST" },
      );
      return true;
    }
    const contentType = request.headers["content-type"];
    if (
      typeof contentType !== "string" ||
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(contentType)
    ) {
      sendJson(
        response,
        400,
        toLayoutErrorResponse(new LayoutOperationError("invalid-request")),
        { Connection: "close" },
      );
      request.socket.destroySoon();
      return true;
    }
    const contentEncoding = request.headers["content-encoding"];
    if (contentEncoding !== undefined && contentEncoding !== "identity") {
      sendJson(
        response,
        400,
        toLayoutErrorResponse(new LayoutOperationError("invalid-request")),
        { Connection: "close" },
      );
      request.socket.destroySoon();
      return true;
    }

    const controller = new AbortController();
    const requestTimer = setTimeout(() => {
      controller.abort(new LayoutOperationError("layout-timeout"));
    }, LAYOUT_LIMITS.requestMilliseconds);
    requestTimer.unref();
    const onRequestAborted = (): void => {
      controller.abort(new LayoutCancelledError());
    };
    const onResponseClosed = (): void => {
      if (!response.writableEnded) {
        controller.abort(new LayoutCancelledError());
      }
    };
    request.once("aborted", onRequestAborted);
    response.once("close", onResponseClosed);

    let readingBody = true;
    try {
      const value = await readBoundedJsonBody(request, controller.signal);
      readingBody = false;
      const result = await service.layout(value, controller.signal);
      sendJson(response, 200, result);
    } catch (error) {
      if (error instanceof LayoutCancelledError) {
        return true;
      }
      const operationError =
        error instanceof LayoutOperationError
          ? error
          : new LayoutOperationError("layout-failed");
      const closeConnection =
        readingBody &&
        (operationError.kind === "layout-limit" ||
          operationError.kind === "layout-timeout");
      sendJson(
        response,
        STATUS_BY_ERROR_KIND[operationError.kind],
        toLayoutErrorResponse(operationError),
        closeConnection ? { Connection: "close" } : undefined,
        closeConnection ? () => request.socket.end() : undefined,
      );
    } finally {
      clearTimeout(requestTimer);
      request.removeListener("aborted", onRequestAborted);
      response.removeListener("close", onResponseClosed);
    }
    return true;
  };
}
