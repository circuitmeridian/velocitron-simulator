import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { createServer } from "vite";

const SIMULATOR_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const VITE_CONFIG = fileURLToPath(
  new URL("../../vite.config.ts", import.meta.url),
);

const NET = {
  name: "Vite layout route test",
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

describe("simulator Vite development server", () => {
  it("rejects a non-loopback development bind when MCP is enabled", async () => {
    // given: an enabling MCP token and a routable Vite host override
    const previousToken = process.env.VELOCITRON_MCP_TOKEN;
    process.env.VELOCITRON_MCP_TOKEN = "0123456789abcdef0123456789abcdef";

    try {
      // when/then: real Vite configuration rejects the public bind before listening
      await expect(createServer({
        configFile: VITE_CONFIG,
        root: SIMULATOR_ROOT,
        server: {
          host: "0.0.0.0",
          port: 0,
          strictPort: true,
        },
      })).rejects.toThrow("MCP requires a loopback HOST.");
    } finally {
      if (previousToken === undefined) delete process.env.VELOCITRON_MCP_TOKEN;
      else process.env.VELOCITRON_MCP_TOKEN = previousToken;
    }
  });

  it("serves the source-control config through the same real Vite API factory", async () => {
    // given: the real Vite configuration without an MCP token
    const previousToken = process.env.VELOCITRON_MCP_TOKEN;
    delete process.env.VELOCITRON_MCP_TOKEN;
    const server = await createServer({
      configFile: VITE_CONFIG,
      root: SIMULATOR_ROOT,
      server: {
        host: "127.0.0.1",
        port: 0,
        strictPort: true,
      },
    });

    try {
      await server.listen();
      const address = server.httpServer?.address();
      if (address === null || address === undefined || typeof address === "string") {
        throw new TypeError("Expected Vite to listen on a TCP address.");
      }

      // when: the browser discovers live source control
      const response = await fetch(
        `http://127.0.0.1:${address.port}/api/source-control/config`,
      );

      // then: Vite serves the shared API route and reports it disabled
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      await expect(response.json()).resolves.toEqual({ enabled: false });
    } finally {
      await server.close();
      if (previousToken === undefined) delete process.env.VELOCITRON_MCP_TOKEN;
      else process.env.VELOCITRON_MCP_TOKEN = previousToken;
    }
  });

  it("serves POST /api/layout through the real Vite configuration", async () => {
    // # given
    const server = await createServer({
      configFile: VITE_CONFIG,
      root: SIMULATOR_ROOT,
      server: {
        host: "127.0.0.1",
        port: 0,
        strictPort: true,
      },
    });

    try {
      await server.listen();
      const address = server.httpServer?.address();
      if (
        address === null ||
        address === undefined ||
        typeof address === "string"
      ) {
        throw new TypeError("Expected Vite to listen on a TCP address.");
      }
      const origin = `http://127.0.0.1:${address.port}`;

      // # when
      const response = await fetch(`${origin}/api/layout`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          requestId: "vite-http-layout",
          revision: 7,
          direction: "LR",
          net: NET,
        }),
      });
      const body = (await response.json()) as {
        readonly ok: boolean;
        readonly requestId: string;
        readonly revision: number;
        readonly geometry: {
          readonly canvas: { readonly width: number; readonly height: number };
          readonly nodes: readonly unknown[];
          readonly arcs: readonly unknown[];
        };
      };

      // # then
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toMatch(/^application\/json\b/u);
      expect(body).toEqual({
        ok: true,
        requestId: "vite-http-layout",
        revision: 7,
        geometry: {
          canvas: {
            width: expect.any(Number),
            height: expect.any(Number),
          },
          nodes: expect.any(Array),
          arcs: expect.any(Array),
        },
      });
      expect(body.geometry.canvas.width).toBeGreaterThan(0);
      expect(body.geometry.canvas.height).toBeGreaterThan(0);
      expect(body.geometry.nodes.length).toBeGreaterThan(0);
      expect(body.geometry.arcs.length).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  });
});
