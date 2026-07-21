import { mkdtemp, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  WORKSPACE_LIMITS,
  WorkspaceHub,
  type WorkspaceDirectoryEntry,
  type WorkspaceFs,
  type WorkspaceWatch,
  type WorkspaceWatcher,
} from "../../src/server/workspace-hub.js";

const ROOT = "/ws";

interface FakeWorkspace {
  readonly fs: WorkspaceFs;
  readonly watch: WorkspaceWatch;
  set(relativePath: string, contents: string): void;
  remove(relativePath: string): void;
  markSymlinkDirectory(relativePath: string): void;
  trigger(): void;
  watcherClosed(): boolean;
}

function makeFakeWorkspace(): FakeWorkspace {
  const files = new Map<string, Buffer>();
  const symlinkDirectories = new Set<string>();
  let onChange: (() => void) | undefined;
  let closed = false;

  const abs = (relativePath: string): string => `${ROOT}/${relativePath}`;

  const fs: WorkspaceFs = {
    async readFile(path) {
      const bytes = files.get(path);
      if (bytes === undefined) {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      return bytes;
    },
    async overwriteFile(path, data) {
      if (!files.has(path)) {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      files.set(path, Buffer.from(data));
    },
    async readdir(path) {
      const prefix = path.endsWith("/") ? path : `${path}/`;
      const children = new Map<string, { isDir: boolean }>();
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) {
          continue;
        }
        const rest = key.slice(prefix.length);
        const slash = rest.indexOf("/");
        if (slash === -1) {
          children.set(rest, { isDir: false });
        } else {
          children.set(rest.slice(0, slash), { isDir: true });
        }
      }
      return [...children.entries()].map(([name, { isDir }]): WorkspaceDirectoryEntry => {
        const childPath = `${prefix}${name}`;
        return {
          name,
          isDirectory: () => isDir,
          isFile: () => !isDir,
          isSymbolicLink: () => symlinkDirectories.has(childPath),
        };
      });
    },
  };

  const watch: WorkspaceWatch = (_root, handler): WorkspaceWatcher => {
    onChange = handler;
    return {
      close() {
        closed = true;
      },
    };
  };

  return {
    fs,
    watch,
    set(relativePath, contents) {
      files.set(abs(relativePath), Buffer.from(contents, "utf8"));
    },
    remove(relativePath) {
      files.delete(abs(relativePath));
    },
    markSymlinkDirectory(relativePath) {
      symlinkDirectories.add(abs(relativePath));
    },
    trigger() {
      onChange?.();
    },
    watcherClosed() {
      return closed;
    },
  };
}

function makeHub(
  fake: FakeWorkspace,
  overrides: { pollMilliseconds?: number; maxFiles?: number; maxEvents?: number } = {},
): WorkspaceHub {
  return new WorkspaceHub({
    root: ROOT,
    fs: fake.fs,
    watch: fake.watch,
    debounceMilliseconds: 1,
    pollMilliseconds: overrides.pollMilliseconds ?? 40,
    maxFiles: overrides.maxFiles,
    maxEvents: overrides.maxEvents,
  });
}

const hubs: WorkspaceHub[] = [];
const tempDirectories: string[] = [];

afterEach(async () => {
  for (const hub of hubs.splice(0)) {
    hub.close();
  }
  await Promise.all(
    tempDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function track(hub: WorkspaceHub): WorkspaceHub {
  hubs.push(hub);
  return hub;
}

describe("WorkspaceHub file listing", () => {
  it("lists .petrinet files in codepoint order with subdir-relative paths", async () => {
    // given: a workspace with nested .petrinet files plus excluded siblings
    const fake = makeFakeWorkspace();
    fake.set("zebra.petrinet", "net z {}");
    fake.set("alpha.petrinet", "net a {}");
    fake.set("sub/nested.petrinet", "net n {}");
    fake.set("readme.md", "not a net");
    fake.set(".hidden.petrinet", "dot file");
    fake.set(".git/config.petrinet", "dot dir");
    fake.set("node_modules/dep.petrinet", "vendored");
    fake.markSymlinkDirectory("linked");
    fake.set("linked/target.petrinet", "symlinked dir");
    const hub = track(makeHub(fake));

    // when: the client lists files
    const listing = await hub.listFiles();

    // then: only real, non-excluded .petrinet files appear, sorted by path
    expect(listing.files.map((entry) => entry.path)).toEqual([
      "alpha.petrinet",
      "sub/nested.petrinet",
      "zebra.petrinet",
    ]);
    // and: each carries a hex sha256 and the listing exposes an event cursor
    expect(listing.files[0].sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(listing.cursor).toBe(0);
  });

  it("rejects a workspace exceeding the file cap", async () => {
    // given: more .petrinet files than the configured cap
    const fake = makeFakeWorkspace();
    fake.set("a.petrinet", "1");
    fake.set("b.petrinet", "2");
    fake.set("c.petrinet", "3");
    const hub = track(makeHub(fake, { maxFiles: 2 }));

    // when/then: listing throws the too-large signal for the route to surface as 500
    await expect(hub.listFiles()).rejects.toMatchObject({ kind: "too-large" });
  });
});

describe("WorkspaceHub read", () => {
  it("returns exact source and sha, and rejects traversal, absolute, and oversized reads", async () => {
    // given: a workspace holding one real file and an oversized file
    const fake = makeFakeWorkspace();
    fake.set("net.petrinet", "net demo {}");
    fake.set("big.petrinet", "x".repeat(WORKSPACE_LIMITS.sourceBytes + 1));
    const hub = track(makeHub(fake));

    // when: the client reads the small file
    const result = await hub.readFile("net.petrinet");

    // then: exact bytes and a hex sha come back
    expect(result).toMatchObject({ path: "net.petrinet", source: "net demo {}" });
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/u);
    // and: unsafe or oversized paths are rejected by kind
    await expect(hub.readFile("../secret.petrinet")).rejects.toMatchObject({
      kind: "invalid-path",
    });
    await expect(hub.readFile("/etc/passwd")).rejects.toMatchObject({
      kind: "invalid-path",
    });
    await expect(hub.readFile("missing.petrinet")).rejects.toMatchObject({
      kind: "file-missing",
    });
    await expect(hub.readFile("big.petrinet")).rejects.toMatchObject({
      kind: "source-limit",
    });
  });
});

describe("WorkspaceHub save", () => {
  it("overwrites an existing file and echoes a modified event with the written sha", async () => {
    // given: a primed workspace with one file and a client polling from its cursor
    const fake = makeFakeWorkspace();
    fake.set("net.petrinet", "net demo {}");
    const hub = track(makeHub(fake));
    const listing = await hub.listFiles();

    // when: the client saves new content
    const poll = hub.poll(listing.cursor, new AbortController().signal);
    const saved = await hub.saveFile("net.petrinet", "net demo { place p }");

    // then: the save reports the written sha and the poll drains a matching modified event
    const result = await poll;
    expect(saved.path).toBe("net.petrinet");
    expect("events" in result ? result.events : []).toEqual([
      { kind: "modified", path: "net.petrinet", sha256: saved.sha256 },
    ]);
    // and: a re-read reflects the written source
    await expect(hub.readFile("net.petrinet")).resolves.toMatchObject({
      source: "net demo { place p }",
    });
  });

  it("refuses to create new files and enforces the size limit", async () => {
    // given: a workspace with one existing file
    const fake = makeFakeWorkspace();
    fake.set("net.petrinet", "net demo {}");
    const hub = track(makeHub(fake));

    // when/then: saving to a non-existent path is file-missing (no-creation rule)
    await expect(hub.saveFile("new.petrinet", "net x {}")).rejects.toMatchObject({
      kind: "file-missing",
    });
    // and: an oversized source is rejected
    await expect(
      hub.saveFile("net.petrinet", "x".repeat(WORKSPACE_LIMITS.sourceBytes + 1)),
    ).rejects.toMatchObject({ kind: "source-limit" });
    // and: an unsafe path is rejected
    await expect(hub.saveFile("../escape.petrinet", "net x {}")).rejects.toMatchObject({
      kind: "invalid-path",
    });
  });
});

describe("WorkspaceHub events long-poll", () => {
  it("resolves immediately when events are newer than the cursor", async () => {
    // given: a save has already advanced the cursor past the client's position
    const fake = makeFakeWorkspace();
    fake.set("net.petrinet", "net demo {}");
    const hub = track(makeHub(fake));
    await hub.listFiles();
    const saved = await hub.saveFile("net.petrinet", "net demo { place p }");

    // when: the client polls from before that save
    const result = await hub.poll(0, new AbortController().signal);

    // then: the pending event drains without waiting
    expect(result).toEqual({
      cursor: 1,
      events: [{ kind: "modified", path: "net.petrinet", sha256: saved.sha256 }],
    });
  });

  it("waits for a watcher-triggered create and classifies it by rescan", async () => {
    // given: a primed workspace and a client waiting from the current cursor
    const fake = makeFakeWorkspace();
    fake.set("net.petrinet", "net demo {}");
    const hub = track(makeHub(fake));
    const listing = await hub.listFiles();
    const poll = hub.poll(listing.cursor, new AbortController().signal);

    // when: a new file appears on disk and the watcher triggers a rescan
    fake.set("added.petrinet", "net added {}");
    fake.trigger();

    // then: the poll resolves with a created event derived from the snapshot diff
    const result = await poll;
    expect("events" in result ? result.events : []).toEqual([
      { kind: "created", path: "added.petrinet", sha256: expect.stringMatching(/^[0-9a-f]{64}$/u) },
    ]);
  });

  it("resolves with an empty batch on timeout", async () => {
    // given: a quiet workspace with a short poll window
    const fake = makeFakeWorkspace();
    fake.set("net.petrinet", "net demo {}");
    const hub = track(makeHub(fake, { pollMilliseconds: 10 }));
    const listing = await hub.listFiles();

    // when: the client polls with nothing pending
    const result = await hub.poll(listing.cursor, new AbortController().signal);

    // then: it times out empty at the same cursor
    expect(result).toEqual({ cursor: listing.cursor, events: [] });
  });

  it("signals reset when the cursor falls behind the retained event ring", async () => {
    // given: a workspace whose event ring holds a single event
    const fake = makeFakeWorkspace();
    fake.set("a.petrinet", "1");
    fake.set("b.petrinet", "2");
    fake.set("c.petrinet", "3");
    const hub = track(makeHub(fake, { maxEvents: 1 }));
    await hub.listFiles();

    // when: three saves evict everything the stale cursor would need
    await hub.saveFile("a.petrinet", "1b");
    await hub.saveFile("b.petrinet", "2b");
    await hub.saveFile("c.petrinet", "3b");

    // then: a poll from the origin cursor asks the client to refetch
    await expect(hub.poll(0, new AbortController().signal)).resolves.toEqual({
      reset: true,
      cursor: 3,
    });
    // and: a poll from within the retained window still drains normally
    await expect(hub.poll(2, new AbortController().signal)).resolves.toMatchObject({
      cursor: 3,
    });
  });
});

describe("WorkspaceHub close", () => {
  it("resolves pending polls empty and closes the watcher", async () => {
    // given: a client holding an open long-poll
    const fake = makeFakeWorkspace();
    fake.set("net.petrinet", "net demo {}");
    const hub = makeHub(fake, { pollMilliseconds: 25_000 });
    const listing = await hub.listFiles();
    const poll = hub.poll(listing.cursor, new AbortController().signal);

    // when: the hub closes
    hub.close();

    // then: the poll resolves empty and the watcher is torn down
    await expect(poll).resolves.toEqual({ cursor: listing.cursor, events: [] });
    expect(fake.watcherClosed()).toBe(true);
  });

  it("emits created events through a real fs.watch over a temp directory", async () => {
    // given: a real workspace directory watched by the default fs.watch
    const directory = await mkdtemp(join(tmpdir(), "velocitron-workspace-"));
    tempDirectories.push(directory);
    await writeFile(join(directory, "seed.petrinet"), "net seed {}", "utf8");
    const hub = track(new WorkspaceHub({ root: directory, debounceMilliseconds: 20 }));
    const listing = await hub.listFiles();

    // when: a new file is written and the client is long-polling
    const poll = hub.poll(listing.cursor, new AbortController().signal);
    await writeFile(join(directory, "later.petrinet"), "net later {}", "utf8");

    // then: the real watcher drives a rescan that reports the created file
    const result = await poll;
    const events = "events" in result ? result.events : [];
    expect(events.some((event) => event.kind === "created" && event.path === "later.petrinet"))
      .toBe(true);
  });
});

describe("WorkspaceHub filesystem containment", () => {
  it("rejects reads and saves that resolve through a symlink out of the root", async () => {
    // given: a real workspace containing a symlinked directory and a symlinked
    // file that both point outside the root (lexically clean paths)
    const outside = await mkdtemp(join(tmpdir(), "velocitron-outside-"));
    tempDirectories.push(outside);
    await writeFile(join(outside, "secret.petrinet"), "net secret {}", "utf8");
    const directory = await mkdtemp(join(tmpdir(), "velocitron-workspace-"));
    tempDirectories.push(directory);
    await writeFile(join(directory, "inside.petrinet"), "net inside {}", "utf8");
    await symlink(outside, join(directory, "evil"), "dir");
    await symlink(join(outside, "secret.petrinet"), join(directory, "alias.petrinet"), "file");
    const hub = track(new WorkspaceHub({ root: directory, debounceMilliseconds: 20 }));

    // when/then: the canonical-path containment check rejects both directions
    await expect(hub.readFile("evil/secret.petrinet")).rejects.toMatchObject({
      kind: "invalid-path",
    });
    await expect(hub.readFile("alias.petrinet")).rejects.toMatchObject({
      kind: "invalid-path",
    });
    await expect(hub.saveFile("alias.petrinet", "net x {}")).rejects.toMatchObject({
      kind: "invalid-path",
    });
    // and: a genuine inside file still reads through the same path
    await expect(hub.readFile("inside.petrinet")).resolves.toMatchObject({
      path: "inside.petrinet",
    });
  });

  it("does not resurrect a file deleted between edit and autosave", async () => {
    // given: a real workspace file the client is about to save back
    const directory = await mkdtemp(join(tmpdir(), "velocitron-workspace-"));
    tempDirectories.push(directory);
    const target = join(directory, "doomed.petrinet");
    await writeFile(target, "net doomed {}", "utf8");
    const hub = track(new WorkspaceHub({ root: directory, debounceMilliseconds: 20 }));

    // when: the file disappears before the save lands
    await unlink(target);

    // then: the non-creating overwrite surfaces file-missing and leaves no file
    await expect(hub.saveFile("doomed.petrinet", "net revived {}")).rejects.toMatchObject({
      kind: "file-missing",
    });
    await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects backslash segments before any path arithmetic", async () => {
    // given: an in-memory workspace
    const fake = makeFakeWorkspace();
    fake.set("net.petrinet", "net demo {}");
    const hub = track(makeHub(fake));

    // when/then: backslashes are refused outright rather than joined
    await expect(hub.readFile("sub\\..\\escape.petrinet")).rejects.toMatchObject({
      kind: "invalid-path",
    });
    await expect(hub.saveFile("net.petrinet\\", "net x {}")).rejects.toMatchObject({
      kind: "invalid-path",
    });
  });
});
