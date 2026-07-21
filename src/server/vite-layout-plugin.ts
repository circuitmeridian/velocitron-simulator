import type { Plugin } from "vite";

import {
  createSimulatorApi,
  type SimulatorApiOptions,
} from "./api.js";
import { assertProductionMcpHost } from "./mcp-route.js";

export function simulatorApiPlugin(
  options: SimulatorApiOptions = {},
): Plugin {
  return {
    name: "velocitron-simulator-api",
    configureServer(server) {
      const api = createSimulatorApi(options);
      const configuredHost = server.config.server.host;
      const host = configuredHost === true
        ? "0.0.0.0"
        : typeof configuredHost === "string"
          ? configuredHost
          : "localhost";
      assertProductionMcpHost(host, api.mcpConfiguration);
      const httpServer = server.httpServer;
      if (httpServer !== null) {
        const close = httpServer.close.bind(httpServer);
        httpServer.close = ((callback?: (error?: Error) => void) => {
          api.close();
          return close(callback);
        }) as typeof httpServer.close;
        httpServer.once("close", () => api.close());
      }

      server.middlewares.use(async (request, response, next) => {
        try {
          const handled = await api.handleRequest(request, response);
          if (!handled) {
            next();
          }
        } catch (error) {
          next(error);
        }
      });
    },
  };
}

/** @deprecated Use simulatorApiPlugin. */
export function layoutRoutePlugin(): Plugin {
  return simulatorApiPlugin();
}
