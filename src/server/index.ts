import { createReadStream, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import {
  createServer,
  type Server,
  type ServerResponse,
} from "node:http";
import { extname, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import {
  createSimulatorApi,
  type SimulatorApi,
} from "./api.js";
import type { LayoutRoute } from "./layout-route.js";
import {
  PINNED_GRAPHVIZ_VERSION,
  verifyGraphvizReady,
} from "./layout.js";
import {
  assertProductionMcpHost,
  resolveMcpConfiguration,
} from "./mcp-route.js";

const clientDirectory = resolve(
  fileURLToPath(new URL("../client/", import.meta.url)),
);

const contentTypes: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

async function sendFile(
  response: ServerResponse,
  filePath: string,
  headOnly: boolean,
): Promise<boolean> {
  let size: number;
  try {
    const metadata = await stat(filePath);
    if (!metadata.isFile()) {
      return false;
    }
    size = metadata.size;
  } catch {
    return false;
  }

  response.writeHead(200, {
    "Content-Type": contentTypes[extname(filePath)] ?? "application/octet-stream",
    "Content-Length": size,
  });
  if (headOnly) {
    response.end();
  } else {
    await pipeline(createReadStream(filePath), response);
  }
  return true;
}

function resolveWorkspaceRoot(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === "") {
    return undefined;
  }
  // pnpm/npm run scripts with the package directory as cwd; INIT_CWD is the
  // directory the user invoked from, so a relative CLI path means "relative
  // to where I ran pnpm", not "relative to apps/simulator".
  const absolute = resolve(process.env.INIT_CWD ?? process.cwd(), raw);
  let isDirectory: boolean;
  try {
    isDirectory = statSync(absolute).isDirectory();
  } catch {
    throw new Error(`Workspace root is not accessible: ${absolute}`);
  }
  if (!isDirectory) {
    throw new Error(`Workspace root is not a directory: ${absolute}`);
  }
  return absolute;
}

export interface SimulatorServerOptions {
  readonly staticDirectory?: string;
  readonly api?: SimulatorApi;
  readonly layoutRoute?: LayoutRoute;
  readonly mcpToken?: string;
  readonly workspaceRoot?: string;
}

export function createSimulatorServer(
  options: SimulatorServerOptions = {},
): Server {
  const staticDirectory = resolve(options.staticDirectory ?? clientDirectory);
  const api = options.api ?? createSimulatorApi({
    layoutRoute: options.layoutRoute,
    mcpToken: options.mcpToken,
    workspaceRoot: options.workspaceRoot,
  });

  const server = createServer(async (request, response) => {
    try {
      response.setHeader("Referrer-Policy", "no-referrer");
      if (await api.handleRequest(request, response)) {
        return;
      }

      if (request.method !== "GET" && request.method !== "HEAD") {
        response.writeHead(405, { Allow: "GET, HEAD" }).end();
        return;
      }

      let pathname: string;
      try {
        pathname = decodeURIComponent(
          new URL(request.url ?? "/", "http://localhost").pathname,
        );
      } catch {
        response.writeHead(400).end();
        return;
      }

      const relativePath = pathname === "/" ? "index.html" : pathname.slice(1);
      const requestedFile = resolve(staticDirectory, relativePath);
      if (
        requestedFile !== staticDirectory &&
        !requestedFile.startsWith(`${staticDirectory}${sep}`)
      ) {
        response.writeHead(400).end();
        return;
      }

      const headOnly = request.method === "HEAD";
      if (await sendFile(response, requestedFile, headOnly)) {
        return;
      }
      if (extname(relativePath) === "") {
        if (
          await sendFile(
            response,
            resolve(staticDirectory, "index.html"),
            headOnly,
          )
        ) {
          return;
        }
      }
      response.writeHead(404).end();
    } catch {
      console.error("Simulator request failed.");
      if (!response.headersSent) {
        response.writeHead(500);
      }
      response.end();
    }
  });
  const close = server.close.bind(server);
  server.close = ((callback?: (error?: Error) => void) => {
    api.close();
    return close(callback);
  }) as Server["close"];
  server.once("close", () => api.close());
  return server;
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const host = process.env.HOST ?? "127.0.0.1";
  const port = Number(process.env.PORT ?? "4173");
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid PORT: ${process.env.PORT}`);
  }

  try {
    const mcpConfiguration = resolveMcpConfiguration(
      process.env.VELOCITRON_MCP_TOKEN,
    );
    assertProductionMcpHost(host, mcpConfiguration);
    const workspaceRoot = resolveWorkspaceRoot(
      process.argv[2] ?? process.env.VELOCITRON_WORKSPACE,
    );
    const server = createSimulatorServer({
      mcpToken: mcpConfiguration.token,
      workspaceRoot,
    });
    await verifyGraphvizReady();
    server.listen(port, host, () => {
      console.log(
        `Velocitron simulator server listening at http://${host}:${port} (Graphviz ${PINNED_GRAPHVIZ_VERSION})`,
      );
    });
  } catch {
    console.error("Simulator server startup failed.");
    process.exitCode = 1;
  }
}
