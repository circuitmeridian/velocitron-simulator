import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createConnection, type Socket } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { LAYOUT_LIMITS } from "../../src/server/layout.js";
import { createLayoutRoute } from "../../src/server/layout-route.js";

const NET = {
  name: "route test",
  places: [{ name: "ready", accepts: ["token"] }],
  transitions: [{ name: "run" }],
  arcs: [
    {
      from: { place: "ready" },
      to: { transition: "run" },
      consume: { type: "token" },
    },
  ],
};

let server: Server;
let origin: string;

beforeAll(async () => {
  const route = createLayoutRoute();
  server = createServer(async (request, response) => {
    if (!(await route(request, response))) {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error === undefined ? resolve() : reject(error)));
  });
});

async function post(body: string, contentType = "application/json"): Promise<Response> {
  return await fetch(`${origin}/api/layout`, {
    method: "POST",
    headers: { "Content-Type": contentType },
    body,
  });
}

async function errorBody(response: Response): Promise<{
  readonly ok: false;
  readonly error: { readonly kind: string; readonly message: string };
}> {
  const value: unknown = await response.json();
  if (
    typeof value !== "object" ||
    value === null ||
    !("ok" in value) ||
    value.ok !== false ||
    !("error" in value) ||
    typeof value.error !== "object" ||
    value.error === null ||
    !("kind" in value.error) ||
    typeof value.error.kind !== "string" ||
    !("message" in value.error) ||
    typeof value.error.message !== "string"
  ) {
    throw new TypeError("Expected a closed layout error response.");
  }
  return value as {
    readonly ok: false;
    readonly error: { readonly kind: string; readonly message: string };
  };
}
async function exchangeUntilClosed(
  request: string,
  drive?: (socket: Socket) => () => void,
  timeoutMilliseconds = 2_000,
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const socket = createConnection(
      Number(new URL(origin).port),
      "127.0.0.1",
    );
    let rawResponse = "";
    let settled = false;
    let connected = false;
    let stopDriving = (): void => undefined;
    // Real TCP integration needs a watchdog because failure means no close event.
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      stopDriving();
      socket.destroy();
      reject(new Error("The server did not close the rejected request."));
    }, timeoutMilliseconds);

    socket.setEncoding("utf8");
    socket.setNoDelay(true);
    socket.on("data", (chunk: string) => {
      rawResponse += chunk;
      stopDriving();
    });
    socket.once("connect", () => {
      connected = true;
      socket.write(request);
      stopDriving = drive?.(socket) ?? stopDriving;
    });
    socket.once("error", (error) => {
      if (!connected && !settled) {
        settled = true;
        clearTimeout(timer);
        stopDriving();
        reject(error);
        return;
      }
      stopDriving();
    });
    socket.once("close", () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      stopDriving();
      resolve(rawResponse);
    });
  });
}

function expectClosedLayoutError(
  rawResponse: string,
  status: number,
  kind: string,
  message: string,
): void {
  const boundary = rawResponse.indexOf("\r\n\r\n");
  expect(boundary).toBeGreaterThan(0);
  const headerLines = rawResponse.slice(0, boundary).split("\r\n");
  expect(headerLines[0]).toBe(`HTTP/1.1 ${status} ${status === 413 ? "Payload Too Large" : "Gateway Timeout"}`);
  const headers = new Map<string, string>();
  for (const line of headerLines.slice(1)) {
    const separator = line.indexOf(":");
    if (separator > 0) {
      headers.set(
        line.slice(0, separator).toLowerCase(),
        line.slice(separator + 1).trim(),
      );
    }
  }
  const responseBody = rawResponse.slice(boundary + 4);
  expect(headers.get("connection")).toBe("close");
  expect(headers.get("content-type")).toBe("application/json; charset=utf-8");
  expect(headers.get("content-length")).toBe(
    String(Buffer.byteLength(responseBody)),
  );
  expect(JSON.parse(responseBody)).toEqual({
    ok: false,
    error: { kind, message },
  });
}


describe("POST /api/layout", () => {
  it("runs a real layout through the HTTP route", async () => {
    const response = await post(
      JSON.stringify({
        requestId: "http-layout",
        revision: 3,
        direction: "LR",
        net: NET,
      }),
    );
    const body: unknown = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body).toMatchObject({
      ok: true,
      requestId: "http-layout",
      revision: 3,
      geometry: {
        nodes: [{ id: expect.stringMatching(/^place:/u) }, { id: expect.stringMatching(/^transition:/u) }],
        arcs: [{ id: expect.stringMatching(/^arc:i:0:/u) }],
      },
    });
  });

  it("rejects malformed JSON with a fixed closed error", async () => {
    const response = await post('{"requestId":');
    const body = await errorBody(response);

    expect(response.status).toBe(400);
    expect(body).toEqual({
      ok: false,
      error: { kind: "invalid-request", message: "Invalid layout request." },
    });
    expect(Object.keys(body)).toEqual(["ok", "error"]);
    expect(Object.keys(body.error)).toEqual(["kind", "message"]);
  });

  it("rejects unknown request members rather than accepting renderer controls", async () => {
    const response = await post(
      JSON.stringify({
        requestId: "closed",
        revision: 1,
        direction: "TB",
        net: NET,
        executable: "/tmp/not-dot",
      }),
    );
    const body = await errorBody(response);

    expect(response.status).toBe(400);
    expect(body.error.kind).toBe("invalid-request");
  });


  it("closes a declared oversized request without waiting for its body", async () => {
    const rawResponse = await exchangeUntilClosed(
      [
        "POST /api/layout HTTP/1.1",
        "Host: localhost",
        "Content-Type: application/json",
        `Content-Length: ${LAYOUT_LIMITS.requestBodyBytes + 1}`,
        "",
        "",
      ].join("\r\n"),
    );

    expectClosedLayoutError(
      rawResponse,
      413,
      "layout-limit",
      "The layout request exceeds a resource limit.",
    );
  });

  it("closes an unterminated chunked request as soon as the streamed body exceeds the cap", async () => {
    const chunk = "x".repeat(LAYOUT_LIMITS.requestBodyBytes + 1);
    const rawResponse = await exchangeUntilClosed(
      [
        "POST /api/layout HTTP/1.1",
        "Host: localhost",
        "Content-Type: application/json",
        "Transfer-Encoding: chunked",
        "",
        `${chunk.length.toString(16)}\r\n${chunk}\r\n`,
      ].join("\r\n"),
    );

    expectClosedLayoutError(
      rawResponse,
      413,
      "layout-limit",
      "The layout request exceeds a resource limit.",
    );
  });

  it("closes a slow body when the whole-request deadline expires", async () => {
    // This real HTTP regression intentionally waits for the production request timer.
    const rawResponse = await exchangeUntilClosed(
      [
        "POST /api/layout HTTP/1.1",
        "Host: localhost",
        "Content-Type: application/json",
        "Transfer-Encoding: chunked",
        "",
        "",
      ].join("\r\n"),
      undefined,
      LAYOUT_LIMITS.requestMilliseconds + 2_000,
    );

    expectClosedLayoutError(
      rawResponse,
      504,
      "layout-timeout",
      "The layout request timed out.",
    );
  });

  it("closes rejected body streams without draining unbounded input", async () => {
    const wrongType = await post("{}", "text/plain");
    expect(wrongType.status).toBe(400);
    expect(wrongType.headers.get("connection")).toBe("close");

    const encoded = await fetch(`${origin}/api/layout`, {
      method: "POST",
      headers: {
        "Content-Encoding": "gzip",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(encoded.status).toBe(400);
    expect(encoded.headers.get("connection")).toBe("close");

    const wrongMethod = await fetch(`${origin}/api/layout`);
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("POST");
  });
});
