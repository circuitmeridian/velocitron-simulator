import { resolve } from "node:path";

import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

import { simulatorApiPlugin } from "./src/server/vite-layout-plugin.js";

const workspaceRootEnv = process.env.VELOCITRON_WORKSPACE;
const workspaceRoot = workspaceRootEnv !== undefined && workspaceRootEnv !== ""
  ? resolve(workspaceRootEnv)
  : undefined;

export default defineConfig({
  plugins: [react(), simulatorApiPlugin({ workspaceRoot })],
  server: {
    allowedHosts: ["localhost", "127.0.0.1", "::1"],
  },
  build: {
    outDir: "dist/client",
    emptyOutDir: true,
  },
});
