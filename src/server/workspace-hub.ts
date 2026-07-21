import { createHash } from "node:crypto";
import { watch } from "node:fs";
import { open, readFile, readdir, realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

import { LIVE_SOURCE_LIMITS } from "./live-source-hub.js";

export const WORKSPACE_LIMITS = Object.freeze({
  debounceMilliseconds: 150,
  maxEvents: 512,
  maxFiles: 2_000,
  pollMilliseconds: 25_000,
  // Mirrors the live-source exact-source byte limit; read/save reuse it.
  sourceBytes: LIVE_SOURCE_LIMITS.sourceBytes,
});

export type WorkspaceEventKind = "created" | "modified" | "deleted";

export interface WorkspaceEvent {
  readonly kind: WorkspaceEventKind;
  readonly path: string;
  readonly sha256?: string;
}

export interface WorkspaceFileEntry {
  readonly path: string;
  readonly sha256: string;
}

export interface WorkspaceFileList {
  readonly files: readonly WorkspaceFileEntry[];
  readonly cursor: number;
}

export interface WorkspaceReadResult {
  readonly path: string;
  readonly source: string;
  readonly sha256: string;
}

export interface WorkspaceSaveResult {
  readonly path: string;
  readonly sha256: string;
}

export type WorkspacePollResult =
  | { readonly reset: true; readonly cursor: number }
  | {
      readonly reset?: false;
      readonly cursor: number;
      readonly events: readonly WorkspaceEvent[];
    };

export type WorkspaceHubErrorKind =
  | "closed"
  | "file-missing"
  | "invalid-path"
  | "source-limit"
  | "too-large";

export class WorkspaceHubError extends Error {
  constructor(readonly kind: WorkspaceHubErrorKind) {
    super(kind);
    this.name = "WorkspaceHubError";
  }
}

/** Directory entry shape shared by `node:fs` `Dirent` and injected fakes. */
export interface WorkspaceDirectoryEntry {
  readonly name: string;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

/** The `node:fs` subset the hub reads/writes bytes through (injectable). */
export interface WorkspaceFs {
  readFile(path: string): Promise<Buffer>;
  /** Overwrite an existing regular file in place; must never create one. */
  overwriteFile(path: string, data: Buffer): Promise<void>;
  readdir(path: string): Promise<readonly WorkspaceDirectoryEntry[]>;
  /**
   * Symlink-resolving canonicalization for the containment check on
   * read/save targets. Optional so pure in-memory fakes (which cannot host
   * symlinks) may omit it; the default `node:fs` implementation provides it.
   */
  realpath?(path: string): Promise<string>;
}

export interface WorkspaceWatcher {
  close(): void;
}

/** Trigger-only watch: fires `onChange` on any change; classification is by rescan. */
export type WorkspaceWatch = (
  root: string,
  onChange: () => void,
) => WorkspaceWatcher;

export interface WorkspaceHubOptions {
  readonly root: string;
  readonly fs?: WorkspaceFs;
  readonly watch?: WorkspaceWatch;
  readonly debounceMilliseconds?: number;
  readonly pollMilliseconds?: number;
  readonly maxFiles?: number;
  readonly maxEvents?: number;
}

interface EventRecord {
  readonly seq: number;
  readonly event: WorkspaceEvent;
}

interface PendingPoll {
  readonly cursor: number;
  readonly resolve: (result: WorkspacePollResult) => void;
  readonly reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
  signal?: AbortSignal;
  onAbort?: () => void;
}

const defaultFs: WorkspaceFs = {
  readFile: (path) => readFile(path),
  // "r+" fails with ENOENT instead of creating, closing the stat-then-write
  // race that would let a save resurrect an externally deleted file.
  overwriteFile: async (path, data) => {
    const handle = await open(path, "r+");
    try {
      await handle.truncate(0);
      await handle.write(data, 0, data.byteLength, 0);
    } finally {
      await handle.close();
    }
  },
  readdir: (path) => readdir(path, { withFileTypes: true }),
  realpath: (path) => realpath(path),
};

const defaultWatch: WorkspaceWatch = (root, onChange) => {
  const watcher = watch(root, { recursive: true }, () => onChange());
  watcher.on("error", () => undefined);
  return { close: () => watcher.close() };
};

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function diffSnapshots(
  previous: ReadonlyMap<string, string>,
  next: ReadonlyMap<string, string>,
): WorkspaceEvent[] {
  const events: WorkspaceEvent[] = [];
  for (const [path, sha256] of next) {
    const before = previous.get(path);
    if (before === undefined) {
      events.push({ kind: "created", path, sha256 });
    } else if (before !== sha256) {
      events.push({ kind: "modified", path, sha256 });
    }
  }
  for (const path of previous.keys()) {
    if (!next.has(path)) {
      events.push({ kind: "deleted", path });
    }
  }
  events.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return events;
}

export class WorkspaceHub {
  private readonly root: string;
  private readonly fs: WorkspaceFs;
  private readonly debounceMilliseconds: number;
  private readonly pollMilliseconds: number;
  private readonly maxFiles: number;
  private readonly maxEvents: number;
  private readonly watcher: WorkspaceWatcher;

  private snapshot = new Map<string, string>();
  private primed = false;
  private cursor = 0;
  private droppedThrough = 0;
  private readonly ring: EventRecord[] = [];
  private readonly pending = new Set<PendingPoll>();
  private debounceTimer?: NodeJS.Timeout;
  private closed = false;
  private realRoot?: string;
  // Serializes scan→apply so a slow scan cannot finish after a newer one and
  // diff its stale view against the newer snapshot (spurious/lost events).
  private scanQueue: Promise<unknown> = Promise.resolve();

  constructor(options: WorkspaceHubOptions) {
    this.root = resolve(options.root);
    this.fs = options.fs ?? defaultFs;
    this.debounceMilliseconds = options.debounceMilliseconds ??
      WORKSPACE_LIMITS.debounceMilliseconds;
    this.pollMilliseconds = options.pollMilliseconds ?? WORKSPACE_LIMITS.pollMilliseconds;
    this.maxFiles = options.maxFiles ?? WORKSPACE_LIMITS.maxFiles;
    this.maxEvents = options.maxEvents ?? WORKSPACE_LIMITS.maxEvents;
    const watchImpl = options.watch ?? defaultWatch;
    this.watcher = watchImpl(this.root, () => this.onWatchTrigger());
  }

  async listFiles(): Promise<WorkspaceFileList> {
    this.assertOpen();
    const next = await this.runScanExclusive(async () => {
      const scanned = await this.scan();
      this.applyScan(scanned);
      return scanned;
    });
    const files = [...next.entries()]
      .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
      .map(([path, sha256]) => ({ path, sha256 }));
    return { files, cursor: this.cursor };
  }

  async readFile(path: string): Promise<WorkspaceReadResult> {
    this.assertOpen();
    const absolute = await this.resolveExisting(path);
    let bytes: Buffer;
    try {
      bytes = await this.fs.readFile(absolute);
    } catch {
      throw new WorkspaceHubError("file-missing");
    }
    if (bytes.byteLength > WORKSPACE_LIMITS.sourceBytes) {
      throw new WorkspaceHubError("source-limit");
    }
    return { path, source: bytes.toString("utf8"), sha256: sha256Hex(bytes) };
  }

  async saveFile(path: string, source: string): Promise<WorkspaceSaveResult> {
    this.assertOpen();
    const bytes = Buffer.from(source, "utf8");
    if (bytes.byteLength > WORKSPACE_LIMITS.sourceBytes) {
      throw new WorkspaceHubError("source-limit");
    }
    // No-creation rule: `resolveExisting` rejects a missing target and
    // `overwriteFile` opens without creating, so a delete racing the save
    // surfaces as file-missing instead of resurrecting the file.
    const absolute = await this.resolveExisting(path);
    try {
      await this.fs.overwriteFile(absolute, bytes);
    } catch {
      throw new WorkspaceHubError("file-missing");
    }
    const sha256 = sha256Hex(bytes);
    // Update the snapshot inline so the watcher rescan does not double-report,
    // but still emit the modified event; the client suppresses its echo by sha.
    this.snapshot.set(path, sha256);
    this.emitEvents([{ kind: "modified", path, sha256 }]);
    return { path, sha256 };
  }

  async poll(cursor: number, signal: AbortSignal): Promise<WorkspacePollResult> {
    if (this.closed) {
      throw new WorkspaceHubError("closed");
    }
    if (cursor < this.droppedThrough) {
      return { reset: true, cursor: this.cursor };
    }
    if (this.cursor > cursor) {
      return { cursor: this.cursor, events: this.eventsSince(cursor) };
    }
    return await new Promise<WorkspacePollResult>((resolve, reject) => {
      const pending: PendingPoll = { cursor, resolve, reject };
      const onAbort = (): void => {
        if (!this.pending.delete(pending)) {
          return;
        }
        this.clearPending(pending);
        reject(new WorkspaceHubError("closed"));
      };
      const timer = setTimeout(() => {
        if (!this.pending.delete(pending)) {
          return;
        }
        this.clearPending(pending);
        resolve(this.pollResult(cursor));
      }, this.pollMilliseconds);
      timer.unref();
      pending.timer = timer;
      pending.signal = signal;
      pending.onAbort = onAbort;
      this.pending.add(pending);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
      }
    });
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    this.watcher.close();
    for (const pending of [...this.pending]) {
      this.pending.delete(pending);
      this.clearPending(pending);
      pending.resolve({ cursor: this.cursor, events: [] });
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new WorkspaceHubError("closed");
    }
  }

  private resolveRelative(path: string): string {
    if (path.length === 0 || path.startsWith("/") || path.includes("\\")) {
      throw new WorkspaceHubError("invalid-path");
    }
    for (const segment of path.split("/")) {
      if (segment === "" || segment === "." || segment === "..") {
        throw new WorkspaceHubError("invalid-path");
      }
    }
    const absolute = join(this.root, path);
    if (absolute !== this.root && !absolute.startsWith(`${this.root}${sep}`)) {
      throw new WorkspaceHubError("invalid-path");
    }
    return absolute;
  }

  /**
   * Lexical validation plus symlink-resolving containment: the canonical
   * target must exist and still live inside the canonical root, so a
   * symlink planted inside the workspace cannot route reads or writes
   * outside it. Skipped when the injected fs provides no `realpath`.
   */
  private async resolveExisting(path: string): Promise<string> {
    const absolute = this.resolveRelative(path);
    if (this.fs.realpath === undefined) {
      return absolute;
    }
    if (this.realRoot === undefined) {
      this.realRoot = await this.fs.realpath(this.root);
    }
    let canonical: string;
    try {
      canonical = await this.fs.realpath(absolute);
    } catch {
      throw new WorkspaceHubError("file-missing");
    }
    if (canonical !== this.realRoot && !canonical.startsWith(`${this.realRoot}${sep}`)) {
      throw new WorkspaceHubError("invalid-path");
    }
    return canonical;
  }

  private applyScan(next: Map<string, string>): void {
    if (!this.primed) {
      this.primed = true;
      this.snapshot = next;
      return;
    }
    const events = diffSnapshots(this.snapshot, next);
    this.snapshot = next;
    if (events.length > 0) {
      this.emitEvents(events);
    }
  }

  private async scan(): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    const walk = async (directory: string, prefix: string): Promise<void> => {
      const entries = await this.fs.readdir(directory);
      for (const entry of entries) {
        const name = entry.name;
        if (entry.isSymbolicLink()) {
          continue;
        }
        if (entry.isDirectory()) {
          if (name.startsWith(".") || name === "node_modules") {
            continue;
          }
          await walk(join(directory, name), `${prefix}${name}/`);
          continue;
        }
        if (!entry.isFile() || name.startsWith(".") || !name.endsWith(".petrinet")) {
          continue;
        }
        const bytes = await this.fs.readFile(join(directory, name));
        result.set(`${prefix}${name}`, sha256Hex(bytes));
        if (result.size > this.maxFiles) {
          throw new WorkspaceHubError("too-large");
        }
      }
    };
    await walk(this.root, "");
    return result;
  }

  private onWatchTrigger(): void {
    if (this.closed) {
      return;
    }
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
    }
    const timer = setTimeout(() => {
      this.debounceTimer = undefined;
      void this.rescan();
    }, this.debounceMilliseconds);
    timer.unref();
    this.debounceTimer = timer;
  }

  private async rescan(): Promise<void> {
    if (this.closed) {
      return;
    }
    await this.runScanExclusive(async () => {
      let next: Map<string, string>;
      try {
        next = await this.scan();
      } catch {
        return;
      }
      if (this.closed) {
        return;
      }
      this.applyScan(next);
    });
  }

  private runScanExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.scanQueue.then(operation, operation);
    this.scanQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private emitEvents(events: readonly WorkspaceEvent[]): void {
    for (const event of events) {
      this.cursor += 1;
      this.ring.push({ seq: this.cursor, event });
    }
    while (this.ring.length > this.maxEvents) {
      const removed = this.ring.shift();
      if (removed !== undefined) {
        this.droppedThrough = removed.seq;
      }
    }
    for (const pending of [...this.pending]) {
      if (this.cursor <= pending.cursor) {
        continue;
      }
      this.pending.delete(pending);
      this.clearPending(pending);
      pending.resolve(this.pollResult(pending.cursor));
    }
  }

  private pollResult(cursor: number): WorkspacePollResult {
    if (cursor < this.droppedThrough) {
      return { reset: true, cursor: this.cursor };
    }
    return { cursor: this.cursor, events: this.eventsSince(cursor) };
  }

  private eventsSince(cursor: number): WorkspaceEvent[] {
    return this.ring
      .filter((record) => record.seq > cursor)
      .map((record) => record.event);
  }

  private clearPending(pending: PendingPoll): void {
    if (pending.timer !== undefined) {
      clearTimeout(pending.timer);
    }
    if (pending.signal !== undefined && pending.onAbort !== undefined) {
      pending.signal.removeEventListener("abort", pending.onAbort);
    }
  }
}

export function createWorkspaceHub(options: WorkspaceHubOptions): WorkspaceHub {
  return new WorkspaceHub(options);
}
