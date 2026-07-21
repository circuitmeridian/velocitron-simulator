// Blocks until the primary Playwright web server (port 4173) answers. That
// server's command is `pnpm run build && pnpm run start`, so a successful
// response means the shared build (including `tsc -b --clean` of dist/server)
// has finished and dist is stable. The secondary workspace-mode server then
// starts against the freshly built dist without racing the clean/rebuild.
const url = process.env.PRIMARY_URL ?? "http://127.0.0.1:4173";
const deadline = Date.now() + 115_000;

while (Date.now() < deadline) {
  try {
    const response = await fetch(url, { method: "HEAD" });
    if (response.ok || response.status === 404) {
      process.exit(0);
    }
  } catch {
    // Server not listening yet; keep polling.
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
}

console.error("Timed out waiting for the primary simulator server.");
process.exit(1);
