import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createSimulatorServer } from "../../src/server/index.js";

let server: Server;
let origin: string;
let staticDirectory: string;

beforeAll(async () => {
  staticDirectory = await mkdtemp(join(tmpdir(), "velocitron-static-test-"));
  await Promise.all([
    writeFile(join(staticDirectory, "index.html"), "simulator index", "utf8"),
    writeFile(join(staticDirectory, "app.js"), "export const ready = true;", "utf8"),
  ]);
  server = createSimulatorServer({
    staticDirectory: `${staticDirectory}${sep}`,
    layoutRoute: async (request, response) => {
      if (request.url !== "/api/layout") return false;
      response.writeHead(418).end("layout route");
      return true;
    },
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
  await rm(staticDirectory, { force: true, recursive: true });
});

describe("simulator static responses", () => {
  it.each([
    ["index", "/", "simulator index", "text/html; charset=utf-8"],
    ["asset", "/app.js", "export const ready = true;", "text/javascript; charset=utf-8"],
    ["SPA fallback", "/editor/session", "simulator index", "text/html; charset=utf-8"],
  ])("sets no-referrer on the %s response", async (_name, path, body, contentType) => {
    const response = await fetch(`${origin}${path}`);

    expect(response.status).toBe(200);
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("content-type")).toBe(contentType);
    await expect(response.text()).resolves.toBe(body);
  });

  it("sets no-referrer before delegating to the layout route", async () => {
    const response = await fetch(`${origin}/api/layout`);

    expect(response.status).toBe(418);
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    await expect(response.text()).resolves.toBe("layout route");
  });

  it("does not route a percent-encoded asset extension to the SPA", async () => {
    const response = await fetch(`${origin}/missing%2Ejs`);

    expect(response.status).toBe(404);
  });

  it("sets no-referrer and the file length on HEAD without sending a body", async () => {
    const response = await fetch(`${origin}/app.js`, { method: "HEAD" });

    expect(response.status).toBe(200);
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("content-length")).toBe(
      String(Buffer.byteLength("export const ready = true;")),
    );
    await expect(response.text()).resolves.toBe("");
  });
});
