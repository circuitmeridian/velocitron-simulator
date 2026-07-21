import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { createSimulatorApi } from "../../src/server/api.js";
import { createSimulatorServer } from "../../src/server/index.js";
import {
  LIVE_SOURCE_LIMITS,
  LiveSourceHub,
} from "../../src/server/live-source-hub.js";

const TOKEN = "0123456789abcdef0123456789abcdef";
const servers: Server[] = [];

async function startServer(
  token: string | undefined,
  pollMilliseconds = 5,
): Promise<{
  readonly origin: string;
  readonly server: Server;
  readonly hub: LiveSourceHub;
}> {
  const hub = new LiveSourceHub({ pollMilliseconds });
  const api = createSimulatorApi({
    mcpToken: token,
    liveSourceHub: hub,
    layoutRoute: async () => false,
  });
  const server = createSimulatorServer({ api });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${address.port}`,
    server,
    hub,
  };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error === undefined ? resolve() : reject(error));
    });
  }));
});

function pollBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sessionId: "page-session",
    sourceId: "simulator.petrinet",
    revision: 0,
    source: "net live {}",
    buildStatus: "ready",
    ...extra,
  };
}

describe("source-control HTTP bridge", () => {
  it("advertises a closed enabled config and accepts the closed poll shape", async () => {
    // given: a server with live MCP source control enabled
    const { origin, hub } = await startServer(TOKEN);

    // when: the browser reads config and publishes one snapshot
    const configResponse = await fetch(`${origin}/api/source-control/config`);
    const wrongConfigMethod = await fetch(`${origin}/api/source-control/config`, {
      method: "POST",
    });
    const pollResponse = await fetch(`${origin}/api/source-control/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify(pollBody()),
    });

    // then: both responses are closed and non-cacheable
    expect(configResponse.status).toBe(200);
    expect(configResponse.headers.get("cache-control")).toBe("no-store");
    await expect(configResponse.json()).resolves.toEqual({ enabled: true });
    expect(wrongConfigMethod.status).toBe(405);
    expect(wrongConfigMethod.headers.get("allow")).toBe("GET");
    expect(pollResponse.status).toBe(200);
    expect(pollResponse.headers.get("cache-control")).toBe("no-store");
    await expect(pollResponse.json()).resolves.toEqual({ ok: true, command: null });
    expect(hub.listSessions()).toHaveLength(1);
  });

  it("removes a page session when the browser disconnects", async () => {
    // given: a browser has published one live page session
    const { origin, hub } = await startServer(TOKEN);
    await fetch(`${origin}/api/source-control/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify(pollBody()),
    });
    expect(hub.listSessions()).toHaveLength(1);

    // when: the page reports its unload through the private disconnect route
    const response = await fetch(`${origin}/api/source-control/disconnect`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ sessionId: "page-session" }),
    });

    // then: the ephemeral mirror no longer advertises the closed page
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(hub.listSessions()).toEqual([]);
  });

  it("closes active long polls before waiting for HTTP shutdown", async () => {
    // given: an enabled server with one browser long poll that would otherwise wait
    const { origin, server, hub } = await startServer(TOKEN, 25_000);
    const poll = fetch(`${origin}/api/source-control/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify(pollBody()),
    });
    for (let attempt = 0; attempt < 100 && hub.listSessions().length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(hub.listSessions()).toHaveLength(1);

    // when: server shutdown begins while the poll is still active
    servers.splice(servers.indexOf(server), 1);
    const closed = new Promise<void>((resolve, reject) => {
      server.close((error) => error === undefined ? resolve() : reject(error));
    });

    // then: closing the hub ends the poll and lets HTTP shutdown finish promptly
    await closed;
    const response = await poll;
    expect(response.status).toBe(400);
  });

  it("disables the private poll bridge when the MCP token is unavailable", async () => {
    // given: a server without an enabling token
    const { origin } = await startServer(undefined);

    // when: config and poll are requested
    const config = await fetch(`${origin}/api/source-control/config`);
    const poll = await fetch(`${origin}/api/source-control/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify(pollBody()),
    });

    // then: config reports disabled and no mirror can be published
    await expect(config.json()).resolves.toEqual({ enabled: false });
    expect(poll.status).toBe(404);
    await expect(poll.json()).resolves.toEqual({
      ok: false,
      error: { kind: "not-found", message: "Not found." },
    });
  });

  it("requires the poll bridge to use the simulator's exact origin", async () => {
    // given: an enabled source-control bridge
    const { origin } = await startServer(TOKEN);

    // when: another loopback origin attempts to publish a browser snapshot
    const response = await fetch(`${origin}/api/source-control/poll`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://127.0.0.1:1",
      },
      body: JSON.stringify(pollBody()),
    });

    // then: the request is rejected before the private protocol reads the body
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "forbidden" });
  });

  it("invalidates the prior mirror when the browser source exceeds the limit", async () => {
    // given: revision zero is currently mirrored for MCP readers
    const { origin, hub } = await startServer(TOKEN);
    await fetch(`${origin}/api/source-control/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify(pollBody()),
    });
    expect(hub.listSessions()).toHaveLength(1);

    // when: the browser advances to a source too large for the live-source contract
    const response = await fetch(`${origin}/api/source-control/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify(pollBody({
        revision: 1,
        source: "x".repeat(LIVE_SOURCE_LIMITS.sourceBytes + 1),
      })),
    });

    // then: the server rejects the publication and does not expose revision zero as current
    expect(response.status).toBe(413);
    expect(hub.listSessions()).toEqual([]);
    await expect(hub.readFresh("page-session")).rejects.toMatchObject({
      kind: "no-session",
    });
  });

  it("rejects extensions, invalid UTF-8, and oversized exact source", async () => {
    // given: an enabled source-control bridge
    const { origin } = await startServer(TOKEN);

    // when: closed-shape, encoding, and source limits are violated
    const extended = await fetch(`${origin}/api/source-control/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify(pollBody({ filesystemPath: "/tmp/net.petrinet" })),
    });
    const invalidUtf8 = await fetch(`${origin}/api/source-control/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: new Uint8Array([0xff, 0xfe]),
    });
    const oversized = await fetch(`${origin}/api/source-control/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify(pollBody({
        source: "x".repeat(LIVE_SOURCE_LIMITS.sourceBytes + 1),
      })),
    });

    // then: the server rejects each at the HTTP trust boundary
    expect(extended.status).toBe(400);
    expect(invalidUtf8.status).toBe(400);
    expect(oversized.status).toBe(413);
    await expect(oversized.json()).resolves.toEqual({
      ok: false,
      error: {
        kind: "source-limit",
        message: "The source exceeds a resource limit.",
      },
    });
  });
});
