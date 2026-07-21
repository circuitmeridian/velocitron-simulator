import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcessWithoutNullStreams, SpawnOptions } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  LAYOUT_LIMITS,
  LayoutCancelledError,
  LayoutOperationError,
  executeGraphviz,
  type SpawnGraphvizProcess,
} from "../../src/server/layout.js";

let fixtureDirectory: string;
let fixturePath: string;

beforeAll(async () => {
  fixtureDirectory = await mkdtemp(join(tmpdir(), "velocitron-layout-test-"));
  fixturePath = join(fixtureDirectory, "fake-dot.mjs");
  await writeFile(
    fixturePath,
    `
process.stdout.on("error", () => undefined);
process.stderr.on("error", () => undefined);
const mode = process.argv[2];
if (mode === "hang") {
  process.on("SIGTERM", () => undefined);
  process.stderr.write("READY");
  // This integration fixture must remain alive so the parent can exercise real signals.
  setInterval(() => undefined, 1000);
} else if (mode === "nonzero") {
  process.stderr.write("private source /tmp/secret command --unsafe");
  process.exitCode = 7;
} else if (mode === "stdout-overflow") {
  process.stdout.write(Buffer.alloc(${LAYOUT_LIMITS.stdoutBytes + 1}, 120));
} else if (mode === "stderr-overflow") {
  process.stderr.write(Buffer.alloc(${LAYOUT_LIMITS.stderrBytes + 1}, 120));
} else if (mode === "invalid-utf8") {
  process.stdout.write(Buffer.from([0xff, 0xfe]));
} else {
  process.stdin.resume();
  process.stdin.once("end", () => process.stdout.write("{}"));
}
`,
    { encoding: "utf8", mode: 0o600 },
  );
});

afterAll(async () => {
  await rm(fixtureDirectory, { force: true, recursive: true });
});

function fakeExecutable(
  mode: string,
  inspect?: (
    command: string,
    arguments_: readonly string[],
    options: SpawnOptions,
  ) => void,
): SpawnGraphvizProcess {
  return (command, arguments_, options) => {
    inspect?.(command, arguments_, options);
    return spawn(process.execPath, [fixturePath, mode], options) as ChildProcessWithoutNullStreams;
  };
}

function expectKind(kind: LayoutOperationError["kind"]): object {
  return expect.objectContaining<Partial<LayoutOperationError>>({ kind });
}

describe("hardened Graphviz child process", () => {
  it("uses only the fixed executable and argv without a shell in a private cwd", async () => {
    let observed = false;
    const spawnProcess = fakeExecutable("nonzero", (command, arguments_, options) => {
      observed = true;
      expect(command).toBe("dot");
      expect(arguments_).toEqual(["-Tjson0"]);
      expect(options.shell).toBe(false);
      expect(options.stdio).toBe("pipe");
      expect(options.cwd).toMatch(/velocitron-layout-/u);
      expect(options.env).toEqual({
        HOME: "",
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
        PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
      });
    });

    await expect(executeGraphviz("digraph G {}", { spawnProcess })).rejects.toEqual(
      expectKind("layout-failed"),
    );
    expect(observed).toBe(true);
  });

  it("maps a missing allowlisted executable to layout-unavailable", async () => {
    const missing: SpawnGraphvizProcess = () => {
      throw Object.assign(new Error("sensitive path"), { code: "ENOENT" });
    };
    await expect(executeGraphviz("digraph G {}", { spawnProcess: missing })).rejects.toEqual(
      expectKind("layout-unavailable"),
    );
  });

  it.each(["stdout-overflow", "stderr-overflow", "invalid-utf8"])(
    "rejects bounded or undecodable %s output",
    async (mode) => {
      await expect(
        executeGraphviz("digraph G {}", { spawnProcess: fakeExecutable(mode) }),
      ).rejects.toEqual(expectKind("layout-failed"));
    },
  );

  it("terminates, escalates, and reaps a timed-out child", async () => {
    let child: ChildProcessWithoutNullStreams | undefined;
    const spawnProcess = fakeExecutable("hang");
    const observingSpawn: SpawnGraphvizProcess = (command, arguments_, options) => {
      child = spawnProcess(command, arguments_, options);
      return child;
    };

    await expect(
      executeGraphviz("digraph G {}", { spawnProcess: observingSpawn }),
    ).rejects.toEqual(expectKind("layout-timeout"));
    expect(child?.signalCode).toBe("SIGKILL");
    expect(child?.exitCode).toBeNull();
  });

  it("terminates and reaps an aborted child without converting cancellation to an operation error", async () => {
    const controller = new AbortController();
    let child: ChildProcessWithoutNullStreams | undefined;
    let notifySpawned: (() => void) | undefined;
    const spawned = new Promise<void>((resolve) => {
      notifySpawned = resolve;
    });
    const baseSpawn = fakeExecutable("hang");
    const observingSpawn: SpawnGraphvizProcess = (command, arguments_, options) => {
      child = baseSpawn(command, arguments_, options);
      child.stderr.once("data", () => notifySpawned?.());
      return child;
    };

    const execution = executeGraphviz("digraph G {}", {
      signal: controller.signal,
      spawnProcess: observingSpawn,
    });
    await spawned;
    controller.abort();

    await expect(execution).rejects.toBeInstanceOf(LayoutCancelledError);
    expect(child?.signalCode).toBe("SIGKILL");
  });
});
