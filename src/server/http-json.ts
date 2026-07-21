import type { IncomingMessage, ServerResponse } from "node:http";
import { TextDecoder } from "node:util";

export type HttpJsonBodyErrorKind = "cancelled" | "invalid" | "too-large";

export class HttpJsonBodyError extends Error {
  constructor(readonly kind: HttpJsonBodyErrorKind) {
    super(kind);
    this.name = "HttpJsonBodyError";
  }
}

export function isJsonContentType(value: string | undefined): boolean {
  return typeof value === "string" &&
    /^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(value);
}

export function hasIdentityContentEncoding(value: string | undefined): boolean {
  return value === undefined || value === "identity";
}

export function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Readonly<Record<string, string>> = {},
  onFinished?: () => void,
): void {
  if (response.destroyed || response.headersSent) {
    return;
  }
  const encoded = Buffer.from(JSON.stringify(body), "utf8");
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Length": encoded.byteLength,
    "Content-Type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  response.end(encoded, onFinished);
}

export function readBoundedJsonBody(
  request: IncomingMessage,
  signal: AbortSignal,
  maximumBytes: number,
): Promise<unknown> {
  const contentLength = request.headers["content-length"];
  if (contentLength !== undefined) {
    if (!/^(0|[1-9]\d*)$/u.test(contentLength)) {
      return Promise.reject(new HttpJsonBodyError("invalid"));
    }
    if (Number(contentLength) > maximumBytes) {
      request.pause();
      return Promise.reject(new HttpJsonBodyError("too-large"));
    }
  }

  return new Promise<unknown>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;

    const cleanup = (): void => {
      request.removeListener("data", onData);
      request.removeListener("end", onEnd);
      request.removeListener("error", onError);
      request.removeListener("aborted", onAborted);
      signal.removeEventListener("abort", onSignalAbort);
    };
    const fail = (error: Error, stopReading: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      chunks.length = 0;
      cleanup();
      if (stopReading) {
        request.pause();
      }
      reject(error);
    };
    const onData = (chunk: Buffer | string): void => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buffer.byteLength > maximumBytes - bytes) {
        fail(new HttpJsonBodyError("too-large"), true);
        return;
      }
      bytes += buffer.byteLength;
      chunks.push(buffer);
    };
    const onEnd = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(
          Buffer.concat(chunks, bytes),
        );
        resolve(JSON.parse(text));
      } catch {
        reject(new HttpJsonBodyError("invalid"));
      }
    };
    const onError = (): void => {
      fail(new HttpJsonBodyError("cancelled"), false);
    };
    const onAborted = (): void => {
      fail(new HttpJsonBodyError("cancelled"), false);
    };
    const onSignalAbort = (): void => {
      fail(new HttpJsonBodyError("cancelled"), true);
    };

    request.on("data", onData);
    request.once("end", onEnd);
    request.once("error", onError);
    request.once("aborted", onAborted);
    signal.addEventListener("abort", onSignalAbort, { once: true });
    if (signal.aborted) {
      onSignalAbort();
    }
  });
}
