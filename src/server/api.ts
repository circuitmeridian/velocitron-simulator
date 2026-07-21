import type { IncomingMessage, ServerResponse } from "node:http";

import { sendJson } from "./http-json.js";
import { createLayoutRoute, type LayoutRoute } from "./layout-route.js";
import { LiveSourceHub } from "./live-source-hub.js";
import {
  createMcpRoute,
  isLoopbackRequest,
  isSameOriginLoopbackRequest,
  resolveMcpConfiguration,
  type McpConfiguration,
} from "./mcp-route.js";
import { createSourceControlRoute } from "./source-control-route.js";
import { createWorkspaceHub, WorkspaceHub } from "./workspace-hub.js";
import { createWorkspaceRoute } from "./workspace-route.js";

export interface SimulatorApiOptions {
  readonly layoutRoute?: LayoutRoute;
  readonly liveSourceHub?: LiveSourceHub;
  readonly mcpToken?: string;
  /** Absolute path to the workspace root; when set the workspace route is enabled. */
  readonly workspaceRoot?: string;
  /** Pre-built hub, for tests; takes precedence over `workspaceRoot`. */
  readonly workspaceHub?: WorkspaceHub;
}

export interface SimulatorApi {
  readonly liveSourceHub: LiveSourceHub;
  readonly mcpConfiguration: McpConfiguration;
  handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<boolean>;
  close(): void;
}

function sourceControlPath(request: IncomingMessage): string | null {
  try {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    return pathname === "/api/source-control/config" ||
        pathname === "/api/source-control/poll" ||
        pathname === "/api/source-control/disconnect"
      ? pathname
      : null;
  } catch {
    return null;
  }
}

function workspacePath(request: IncomingMessage): string | null {
  try {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    return pathname === "/api/workspace/config" ||
        pathname === "/api/workspace/files" ||
        pathname === "/api/workspace/read" ||
        pathname === "/api/workspace/save" ||
        pathname === "/api/workspace/events"
      ? pathname
      : null;
  } catch {
    return null;
  }
}

export function createSimulatorApi(
  options: SimulatorApiOptions = {},
): SimulatorApi {
  const liveSourceHub = options.liveSourceHub ?? new LiveSourceHub();
  const mcpConfiguration = resolveMcpConfiguration(
    options.mcpToken ?? process.env.VELOCITRON_MCP_TOKEN,
  );
  const mcpRoute = createMcpRoute(liveSourceHub, mcpConfiguration);
  const sourceControlRoute = createSourceControlRoute(
    liveSourceHub,
    mcpConfiguration.enabled,
  );
  const layoutRoute = options.layoutRoute ?? createLayoutRoute();
  const workspaceHub = options.workspaceHub ??
    (options.workspaceRoot !== undefined
      ? createWorkspaceHub({ root: options.workspaceRoot })
      : null);
  const workspaceRoute = createWorkspaceRoute(workspaceHub);

  return {
    liveSourceHub,
    mcpConfiguration,
    async handleRequest(request, response) {
      const sourcePath = sourceControlPath(request);
      const sourceRequestAllowed = sourcePath !== null &&
          sourcePath !== "/api/source-control/config"
        ? isSameOriginLoopbackRequest(request)
        : isLoopbackRequest(request);
      if (
        mcpConfiguration.enabled && sourcePath !== null &&
        !sourceRequestAllowed
      ) {
        sendJson(response, 403, { error: "forbidden" });
        return true;
      }
      const wsPath = workspacePath(request);
      const workspaceRequestAllowed = wsPath !== null &&
          wsPath !== "/api/workspace/config"
        // Browsers omit the Origin header on same-origin GET requests (e.g. the
        // `GET /api/workspace/files` listing), so a strict same-origin check
        // would 403 the panel's own file list. Accept a same-origin request, or
        // an Origin-less loopback request — a cross-origin fetch always carries
        // an Origin, so this still rejects off-origin reads while letting the
        // browser's own header-less GETs through.
        ? isSameOriginLoopbackRequest(request) ||
          (request.headers.origin === undefined && isLoopbackRequest(request))
        : isLoopbackRequest(request);
      if (
        workspaceHub !== null && wsPath !== null && !workspaceRequestAllowed
      ) {
        sendJson(response, 403, { error: "forbidden" });
        return true;
      }
      if (await mcpRoute(request, response)) {
        return true;
      }
      if (await sourceControlRoute(request, response)) {
        return true;
      }
      if (await workspaceRoute(request, response)) {
        return true;
      }
      return await layoutRoute(request, response);
    },
    close() {
      liveSourceHub.close();
      workspaceHub?.close();
    },
  };
}
