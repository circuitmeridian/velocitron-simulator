import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createSimulatorApi } from "../../src/server/api.js";
import { createSimulatorServer } from "../../src/server/index.js";
import {
  LiveSourceHub,
  sourceSha256,
  type SourceControlCommand,
} from "../../src/server/live-source-hub.js";
import {
  assertProductionMcpHost,
  resolveMcpConfiguration,
} from "../../src/server/mcp-route.js";

const TOKEN = "0123456789abcdef0123456789abcdef";

interface BrowserState {
  revision: number;
  source: string;
  buildStatus: "idle" | "ready";
}

let server: Server;
let hub: LiveSourceHub;
let origin: string;
let browserController: AbortController;
let browserTask: Promise<void>;

async function waitForSession(): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (hub.listSessions().length === 1) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Browser session was not published.");
}

async function runBrowser(
  state: BrowserState,
  signal: AbortSignal,
): Promise<void> {
  let completion: { commandId: string; status: "applied" | "unchanged" | "conflict" } | undefined;
  while (!signal.aborted) {
    try {
      const response = await fetch(`${origin}/api/source-control/poll`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({
          sessionId: "page-session",
          sourceId: "simulator.petrinet",
          revision: state.revision,
          source: state.source,
          buildStatus: state.buildStatus,
          ...(completion === undefined ? {} : { completion }),
        }),
        signal,
      });
      if (!response.ok) {
        throw new Error(`Browser poll failed with ${response.status}.`);
      }
      completion = undefined;
      const body = await response.json() as {
        readonly ok: true;
        readonly command: SourceControlCommand | null;
      };
      const command = body.command;
      if (command === null) continue;
      if (command.kind === "refresh-source") {
        completion = { commandId: command.commandId, status: "unchanged" };
        continue;
      }
      if (command.expectedRevision !== state.revision) {
        completion = { commandId: command.commandId, status: "conflict" };
      } else if (command.source === state.source) {
        completion = { commandId: command.commandId, status: "unchanged" };
      } else {
        state.source = command.source;
        state.revision += 1;
        state.buildStatus = "idle";
        completion = { commandId: command.commandId, status: "applied" };
      }
    } catch (error) {
      if (signal.aborted) return;
      throw error;
    }
  }
}

beforeEach(async () => {
  hub = new LiveSourceHub({ pollMilliseconds: 100, commandMilliseconds: 2_000 });
  const api = createSimulatorApi({
    liveSourceHub: hub,
    mcpToken: TOKEN,
    layoutRoute: async () => false,
  });
  server = createSimulatorServer({ api });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  origin = `http://127.0.0.1:${address.port}`;
  browserController = new AbortController();
  browserTask = runBrowser(
    { revision: 0, source: "net live {}", buildStatus: "ready" },
    browserController.signal,
  );
  await waitForSession();
});

afterEach(async () => {
  browserController.abort();
  await browserTask;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error === undefined ? resolve() : reject(error));
  });
});

async function connectClient(): Promise<Client> {
  const client = new Client({ name: "server-integration-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
    requestInit: {
      headers: { Authorization: `Bearer ${TOKEN}` },
    },
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      expect(response.headers.get("cache-control")).toMatch(/^no-(?:cache|store)$/u);
      return response;
    },
  });
  await client.connect(transport);
  expect(transport.sessionId).toBeUndefined();
  return client;
}

function structured(result: unknown): Record<string, unknown> {
  if (
    typeof result !== "object" || result === null ||
    !("structuredContent" in result) ||
    typeof result.structuredContent !== "object" ||
    result.structuredContent === null
  ) {
    throw new TypeError("Expected structured MCP content.");
  }
  return result.structuredContent as Record<string, unknown>;
}

function toolText(result: unknown): string {
  if (
    typeof result !== "object" || result === null || !("content" in result) ||
    !Array.isArray(result.content) || result.content.length === 0
  ) {
    throw new TypeError("Expected MCP tool content.");
  }
  const first: unknown = result.content[0];
  if (
    typeof first !== "object" || first === null || !("type" in first) ||
    first.type !== "text" || !("text" in first) || typeof first.text !== "string"
  ) {
    throw new TypeError("Expected MCP text tool content.");
  }
  return first.text;
}

async function postWithHost(host: string, body: unknown): Promise<{
  readonly status: number;
  readonly body: unknown;
}> {
  const url = new URL(`${origin}/mcp`);
  return await new Promise((resolve, reject) => {
    const encoded = JSON.stringify(body);
    const request = httpRequest({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(encoded),
        Host: host,
      },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.once("end", () => resolve({
        status: response.statusCode ?? 0,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      }));
    });
    request.once("error", reject);
    request.end(encoded);
  });
}

describe("POST /mcp", () => {
  it("serves the approved tools through the official MCP client", async () => {
    // given: an authenticated official Streamable HTTP client and a live browser page
    const client = await connectClient();

    try {
      // when: the client discovers tools and performs a fresh read
      const tools = await client.listTools();
      const read = await client.callTool({
        name: "read_petrinet_source",
        arguments: { sessionId: "page-session" },
      });
      const readValue = structured(read);

      // then: the narrow source-control tool surface and exact version are exposed
      expect(tools.tools.map((tool) => tool.name)).toEqual([
        "list_simulator_sessions",
        "read_petrinet_source",
        "replace_petrinet_source",
      ]);
      expect(readValue).toEqual({
        sourceId: "simulator.petrinet",
        source: "net live {}",
        utf8Bytes: Buffer.byteLength("net live {}", "utf8"),
        buildStatus: "ready",
        version: {
          sessionId: "page-session",
          revision: 0,
          sha256: sourceSha256("net live {}"),
        },
      });

      // when: the exact current source is submitted first
      const unchanged = await client.callTool({
        name: "replace_petrinet_source",
        arguments: {
          sessionId: "page-session",
          expectedVersion: readValue.version,
          source: "net live {}",
        },
      });

      // then: the browser acknowledges without allocating a new revision
      expect(structured(unchanged)).toMatchObject({
        status: "unchanged",
        version: { revision: 0 },
      });

      // when: invalid DSL is submitted against that exact version
      const replaced = await client.callTool({
        name: "replace_petrinet_source",
        arguments: {
          sessionId: "page-session",
          expectedVersion: readValue.version,
          source: "invalid DSL is still exact source",
        },
      });

      // then: success waits for browser application and republishes its next revision
      expect(replaced.isError).not.toBe(true);
      expect(structured(replaced)).toEqual({
        status: "applied",
        sourceId: "simulator.petrinet",
        source: "invalid DSL is still exact source",
        utf8Bytes: Buffer.byteLength("invalid DSL is still exact source", "utf8"),
        buildStatus: "idle",
        version: {
          sessionId: "page-session",
          revision: 1,
          sha256: sourceSha256("invalid DSL is still exact source"),
        },
      });

      // and: reusing the stale version reports a conflict without overwriting
      const conflict = await client.callTool({
        name: "replace_petrinet_source",
        arguments: {
          sessionId: "page-session",
          expectedVersion: readValue.version,
          source: "must not win",
        },
      });
      expect(conflict.isError).toBe(true);
      expect(JSON.parse(toolText(conflict))).toMatchObject({
        ok: false,
        error: { kind: "stale-source-version" },
        currentVersion: { revision: 1 },
      });
    } finally {
      await client.close();
    }
  });

  it("lists and reads the dynamic live-source resource", async () => {
    // given: an authenticated official MCP client
    const client = await connectClient();

    try {
      // when: resources are listed and the live source URI is read
      const resources = await client.listResources();
      const uri = "velocitron://simulator/page-session/source";
      const resource = await client.readResource({ uri });

      // then: the dynamic resource is discoverable and also forces a fresh read
      expect(resources.resources).toContainEqual(expect.objectContaining({
        uri,
        mimeType: "text/plain; charset=utf-8",
      }));
      const content = resource.contents[0];
      if (content === undefined || !("text" in content)) {
        throw new TypeError("Expected a text resource.");
      }
      expect(content.mimeType).toBe("text/plain; charset=utf-8");
      expect(content.text).toBe("net live {}");
    } finally {
      await client.close();
    }
  });

  it("cancels pending source work when an MCP response socket closes", async () => {
    // given: a mirrored session whose browser has stopped polling
    browserController.abort();
    await browserTask;
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "read_petrinet_source",
        arguments: { sessionId: "page-session" },
      },
    });
    const url = new URL(`${origin}/mcp`);

    // when: a client closes the socket after the streaming response starts
    await new Promise<void>((resolve, reject) => {
      const request = httpRequest({
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: "POST",
        headers: {
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${TOKEN}`,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          "MCP-Protocol-Version": "2025-11-25",
        },
      }, (response) => {
        response.destroy();
        request.destroy();
        resolve();
      });
      request.once("error", (error) => {
        if ((error as NodeJS.ErrnoException).code !== "ECONNRESET") reject(error);
      });
      request.end(body);
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    // then: the aborted read command is not delivered to a later browser poll
    const result = await hub.poll({
      sessionId: "page-session",
      sourceId: "simulator.petrinet",
      revision: 0,
      source: "net live {}",
      buildStatus: "ready",
    }, new AbortController().signal);
    expect(result).toEqual({ ok: true, command: null });
  });

  it("requires bearer authentication and loopback Host and Origin", async () => {
    // given: a JSON request without MCP credentials
    const request = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };

    // when: it is sent without a bearer token
    const unauthorized = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });

    // then: the error is fixed, redacted, and not cacheable
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("cache-control")).toBe("no-store");
    await expect(unauthorized.json()).resolves.toEqual({ error: "unauthorized" });

    // when: authenticated requests claim a non-loopback origin or host
    const forbiddenOrigin = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/json",
        Origin: "https://attacker.example",
      },
      body: JSON.stringify(request),
    });
    const forbiddenHost = await postWithHost("attacker.example", request);

    // then: both DNS-rebinding surfaces are rejected identically
    expect(forbiddenOrigin.status).toBe(403);
    expect(forbiddenHost.status).toBe(403);
    await expect(forbiddenOrigin.json()).resolves.toEqual({ error: "forbidden" });
    expect(forbiddenHost.body).toEqual({ error: "forbidden" });
  });
});

describe("production MCP configuration", () => {
  it("disables an absent token and rejects an invalid configured token", () => {
    // when: absent, short, and sufficiently long tokens are resolved
    const absent = resolveMcpConfiguration(undefined);
    const enabled = resolveMcpConfiguration(TOKEN);

    // then: absence disables MCP, invalid configuration fails, and a valid token enables it
    expect(absent).toEqual({ enabled: false });
    expect(() => resolveMcpConfiguration("too-short")).toThrow(
      "VELOCITRON_MCP_TOKEN must be strict UTF-8 and at least 32 bytes.",
    );
    expect(enabled).toEqual({ enabled: true, token: TOKEN });
  });

  it("rejects a non-loopback production HOST when MCP is enabled", () => {
    // given: enabled MCP configuration
    const configuration = resolveMcpConfiguration(TOKEN);

    // when/then: loopback hosts are accepted and routable hosts are rejected
    expect(() => assertProductionMcpHost("127.0.0.1", configuration)).not.toThrow();
    expect(() => assertProductionMcpHost("localhost", configuration)).not.toThrow();
    expect(() => assertProductionMcpHost("0.0.0.0", configuration)).toThrow(
      "MCP requires a loopback HOST.",
    );
  });
});
