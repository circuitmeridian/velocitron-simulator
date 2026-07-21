import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createSimulatorApi } from "../../src/server/api.js";
import { createSimulatorServer } from "../../src/server/index.js";
import { WORKSPACE_LIMITS, WorkspaceHub } from "../../src/server/workspace-hub.js";

const servers: Server[] = [];
const tempDirectories: string[] = [];

async function makeWorkspaceDirectory(
  files: Readonly<Record<string, string>>,
): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "velocitron-workspace-"));
  tempDirectories.push(directory);
  for (const [name, contents] of Object.entries(files)) {
    const target = join(directory, name);
    await writeFile(target, contents, "utf8");
  }
  return directory;
}

async function startServer(
  hub: WorkspaceHub | null,
): Promise<{ readonly origin: string; readonly server: Server }> {
  const api = createSimulatorApi({
    layoutRoute: async () => false,
    ...(hub === null ? {} : { workspaceHub: hub }),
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
  return { origin: `http://127.0.0.1:${address.port}`, server };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error === undefined ? resolve() : reject(error)));
    });
  }));
  await Promise.all(
    tempDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function waitForConnection(server: Server): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const count = await new Promise<number>((resolve) => {
      server.getConnections((_error, value) => resolve(value));
    });
    if (count > 0) {
      // Give the request body time to be read and the hub poll to register.
      await new Promise((resolve) => setTimeout(resolve, 20));
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function get(origin: string, path: string, sameOrigin = true): Promise<Response> {
  return fetch(`${origin}${path}`, {
    headers: sameOrigin ? { Origin: origin } : {},
  });
}

function post(
  origin: string,
  path: string,
  body: unknown,
  originHeader: string | undefined = origin,
): Promise<Response> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (originHeader !== undefined) {
    headers.Origin = originHeader;
  }
  return fetch(`${origin}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

describe("workspace HTTP config", () => {
  it("reports disabled and 404s file operations when no workspace root is set", async () => {
    // given: a server with no workspace configured
    const { origin } = await startServer(null);

    // when: the browser probes config and the files endpoint
    const config = await get(origin, "/api/workspace/config");
    const files = await get(origin, "/api/workspace/files");

    // then: config is closed-disabled and file operations are absent
    expect(config.status).toBe(200);
    await expect(config.json()).resolves.toEqual({ enabled: false });
    expect(files.status).toBe(404);
  });

  it("reports enabled when a workspace hub is mounted", async () => {
    // given: a server backed by a real workspace directory
    const directory = await makeWorkspaceDirectory({ "a.petrinet": "net a {}" });
    const { origin } = await startServer(new WorkspaceHub({ root: directory }));

    // when/then: config advertises the workspace
    await expect((await get(origin, "/api/workspace/config")).json()).resolves.toEqual({
      enabled: true,
    });
  });
});

describe("workspace HTTP files/read/save", () => {
  it("lists files sorted with subdir-relative paths", async () => {
    // given: a workspace with a nested file
    const directory = await makeWorkspaceDirectory({
      "zeta.petrinet": "net z {}",
      "alpha.petrinet": "net a {}",
    });
    await writeFile(join(directory, "notes.txt"), "ignore me", "utf8");
    const { origin } = await startServer(new WorkspaceHub({ root: directory }));

    // when: the browser lists files
    const response = await get(origin, "/api/workspace/files");
    const body = await response.json() as {
      files: { path: string; sha256: string }[];
      cursor: number;
    };

    // then: only .petrinet files come back, sorted by path, with a cursor
    expect(response.status).toBe(200);
    expect(body.files.map((entry) => entry.path)).toEqual([
      "alpha.petrinet",
      "zeta.petrinet",
    ]);
    expect(body.cursor).toBe(0);
  });

  it("reads a file and maps missing, unsafe, and oversized reads to statuses", async () => {
    // given: a workspace with a normal file and an oversized file
    const directory = await makeWorkspaceDirectory({
      "net.petrinet": "net demo {}",
      "big.petrinet": "x".repeat(WORKSPACE_LIMITS.sourceBytes + 1),
    });
    const { origin } = await startServer(new WorkspaceHub({ root: directory }));

    // when: the browser reads valid and invalid paths
    const ok = await post(origin, "/api/workspace/read", { path: "net.petrinet" });
    const missing = await post(origin, "/api/workspace/read", { path: "gone.petrinet" });
    const unsafe = await post(origin, "/api/workspace/read", { path: "../escape.petrinet" });
    const oversized = await post(origin, "/api/workspace/read", { path: "big.petrinet" });

    // then: statuses and error kinds match the contract
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toMatchObject({
      path: "net.petrinet",
      source: "net demo {}",
    });
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toEqual({ error: "file-missing" });
    expect(unsafe.status).toBe(400);
    await expect(unsafe.json()).resolves.toEqual({ error: "invalid-path" });
    expect(oversized.status).toBe(413);
  });

  it("overwrites existing files and refuses to create new ones", async () => {
    // given: a workspace with one existing file
    const directory = await makeWorkspaceDirectory({ "net.petrinet": "net demo {}" });
    const { origin } = await startServer(new WorkspaceHub({ root: directory }));

    // when: the browser saves an existing path and a new path
    const saved = await post(origin, "/api/workspace/save", {
      path: "net.petrinet",
      source: "net demo { place p }",
    });
    const created = await post(origin, "/api/workspace/save", {
      path: "fresh.petrinet",
      source: "net fresh {}",
    });

    // then: the existing save succeeds and returns a sha; the new path is refused
    expect(saved.status).toBe(200);
    await expect(saved.json()).resolves.toMatchObject({ path: "net.petrinet" });
    expect(created.status).toBe(404);
    await expect(created.json()).resolves.toEqual({ error: "file-missing" });
  });
});

describe("workspace HTTP events", () => {
  it("drains a save echo immediately and then times out empty", async () => {
    // given: a workspace whose save advances the event cursor
    const directory = await makeWorkspaceDirectory({ "net.petrinet": "net demo {}" });
    const { origin } = await startServer(
      new WorkspaceHub({ root: directory, pollMilliseconds: 30 }),
    );
    await get(origin, "/api/workspace/files");
    const saved = await post(origin, "/api/workspace/save", {
      path: "net.petrinet",
      source: "net demo { place p }",
    });
    const savedSha = (await saved.json() as { sha256: string }).sha256;

    // when: the browser polls from before the save, then again from the drained cursor
    const drain = await post(origin, "/api/workspace/events", { cursor: 0 });
    const drainBody = await drain.json() as {
      cursor: number;
      events: { kind: string; path: string; sha256?: string }[];
    };
    const idle = await post(origin, "/api/workspace/events", { cursor: drainBody.cursor });
    const idleBody = await idle.json() as { cursor: number; events: unknown[] };

    // then: the first poll drains the modified echo, the second times out empty
    expect(drain.status).toBe(200);
    expect(drainBody.events).toEqual([
      { kind: "modified", path: "net.petrinet", sha256: savedSha },
    ]);
    expect(idle.status).toBe(200);
    expect(idleBody).toEqual({ cursor: drainBody.cursor, events: [] });
  });

  it("ends an in-flight long poll when the server closes", async () => {
    // given: a long-poll held open against an otherwise-idle workspace
    const directory = await makeWorkspaceDirectory({ "net.petrinet": "net demo {}" });
    const { origin, server } = await startServer(
      new WorkspaceHub({ root: directory, pollMilliseconds: 25_000 }),
    );
    const listing = await (await get(origin, "/api/workspace/files")).json() as {
      cursor: number;
    };
    const poll = post(origin, "/api/workspace/events", { cursor: listing.cursor });
    await waitForConnection(server);

    // when: the server begins shutdown while the poll is still open
    servers.splice(servers.indexOf(server), 1);
    const closed = new Promise<void>((resolve, reject) => {
      server.close((error) => (error === undefined ? resolve() : reject(error)));
    });

    // then: closing resolves the poll with an empty batch and shutdown completes
    await closed;
    const response = await poll;
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      cursor: listing.cursor,
      events: [],
    });
  });
});

describe("workspace HTTP loopback gating", () => {
  it("allows cross-origin loopback for config but requires same-origin for files", async () => {
    // given: an enabled workspace server
    const directory = await makeWorkspaceDirectory({ "a.petrinet": "net a {}" });
    const { origin } = await startServer(new WorkspaceHub({ root: directory }));

    // when: config is read cross-origin and files is read same-origin vs cross-origin
    const config = await fetch(`${origin}/api/workspace/config`, {
      headers: { Origin: "http://127.0.0.1:1" },
    });
    const sameOriginFiles = await get(origin, "/api/workspace/files");
    const crossOriginFiles = await fetch(`${origin}/api/workspace/files`, {
      headers: { Origin: "http://127.0.0.1:1" },
    });

    // then: config tolerates another loopback origin; files rejects it
    expect(config.status).toBe(200);
    expect(sameOriginFiles.status).toBe(200);
    expect(crossOriginFiles.status).toBe(403);
    await expect(crossOriginFiles.json()).resolves.toEqual({ error: "forbidden" });
  });
});
