import { createHash, randomUUID } from "node:crypto";

export const LIVE_SOURCE_LIMITS = Object.freeze({
  bodyMilliseconds: 3_000,
  commandMilliseconds: 15_000,
  commandsPerSession: 8,
  identifierCharacters: 128,
  pollMilliseconds: 25_000,
  requestBodyBytes: 2_097_152,
  sessionIdleMilliseconds: 120_000,
  sessions: 32,
  sourceBytes: 262_144,
});

export const BUILD_STATUSES = [
  "idle",
  "compiling",
  "awaiting-geometry",
  "invalid",
  "operation-failed",
  "ready",
] as const;

export type LiveBuildStatus = (typeof BUILD_STATUSES)[number];
export type SourceControlCompletionStatus =
  | "applied"
  | "unchanged"
  | "conflict"
  | "superseded";

export interface LiveSourceVersion {
  readonly sessionId: string;
  readonly revision: number;
  readonly sha256: string;
}

export interface LiveSourceSnapshot {
  readonly sourceId: string;
  readonly source: string;
  readonly utf8Bytes: number;
  readonly buildStatus: LiveBuildStatus;
  readonly version: LiveSourceVersion;
}

export interface ListedLiveSourceSession {
  readonly sourceId: string;
  readonly utf8Bytes: number;
  readonly buildStatus: LiveBuildStatus;
  readonly version: LiveSourceVersion;
}

export interface SourceControlCompletion {
  readonly commandId: string;
  readonly status: SourceControlCompletionStatus;
}

export interface SourceControlPollRequest {
  readonly sessionId: string;
  readonly sourceId: string;
  readonly revision: number;
  readonly source: string;
  readonly buildStatus: LiveBuildStatus;
  readonly completion?: SourceControlCompletion;
}

export type SourceControlCommand =
  | {
      readonly commandId: string;
      readonly kind: "refresh-source";
    }
  | {
      readonly commandId: string;
      readonly kind: "replace-source";
      readonly expectedRevision: number;
      readonly source: string;
    };

export interface SourceControlPollResponse {
  readonly ok: true;
  readonly command: SourceControlCommand | null;
}

export type LiveSourceHubErrorKind =
  | "closed"
  | "command-timeout"
  | "conflict"
  | "invalid-snapshot"
  | "no-session"
  | "poll-active"
  | "queue-full"
  | "source-limit"
  | "superseded"
  | "unavailable";

export class LiveSourceHubError extends Error {
  constructor(
    readonly kind: LiveSourceHubErrorKind,
    readonly currentVersion?: LiveSourceVersion,
  ) {
    super(kind);
    this.name = "LiveSourceHubError";
  }
}

interface PendingPoll {
  readonly resolve: (command: SourceControlCommand | null) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
  readonly signal: AbortSignal;
  readonly onAbort: () => void;
}

interface CommandRecord {
  readonly command: SourceControlCommand;
  readonly sourceId: string;
  readonly expectedVersion?: LiveSourceVersion;
  readonly replacementSource?: string;
  readonly resolve: (snapshot: LiveSourceSnapshot) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
  readonly signal?: AbortSignal;
  readonly onAbort?: () => void;
  settled: boolean;
}

interface SessionState {
  snapshot: LiveSourceSnapshot;
  lastSeenAt: number;
  pendingPoll?: PendingPoll;
  readonly queue: CommandRecord[];
  inFlight?: CommandRecord;
  readonly recentCommandIds: string[];
}

export interface LiveSourceHubOptions {
  readonly commandMilliseconds?: number;
  readonly commandsPerSession?: number;
  readonly pollMilliseconds?: number;
  readonly sessionIdleMilliseconds?: number;
  readonly sessions?: number;
}

function versionEquals(left: LiveSourceVersion, right: LiveSourceVersion): boolean {
  return left.sessionId === right.sessionId &&
    left.revision === right.revision && left.sha256 === right.sha256;
}

function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function sourceSha256(source: string): string {
  return createHash("sha256").update(source, "utf8").digest("hex");
}

export function assertLiveSource(source: string): void {
  if (
    hasUnpairedSurrogate(source) ||
    Buffer.byteLength(source, "utf8") > LIVE_SOURCE_LIMITS.sourceBytes
  ) {
    throw new LiveSourceHubError("source-limit");
  }
}

function snapshotFromPoll(request: SourceControlPollRequest): LiveSourceSnapshot {
  assertLiveSource(request.source);
  return {
    sourceId: request.sourceId,
    source: request.source,
    utf8Bytes: Buffer.byteLength(request.source, "utf8"),
    buildStatus: request.buildStatus,
    version: {
      sessionId: request.sessionId,
      revision: request.revision,
      sha256: sourceSha256(request.source),
    },
  };
}

export class LiveSourceHub {
  private readonly commandMilliseconds: number;
  private readonly commandsPerSession: number;
  private readonly pollMilliseconds: number;
  private readonly sessionIdleMilliseconds: number;
  private readonly maximumSessions: number;
  private readonly sessions = new Map<string, SessionState>();
  private closed = false;

  constructor(options: LiveSourceHubOptions = {}) {
    this.commandMilliseconds = options.commandMilliseconds ??
      LIVE_SOURCE_LIMITS.commandMilliseconds;
    this.commandsPerSession = options.commandsPerSession ??
      LIVE_SOURCE_LIMITS.commandsPerSession;
    this.pollMilliseconds = options.pollMilliseconds ??
      LIVE_SOURCE_LIMITS.pollMilliseconds;
    this.sessionIdleMilliseconds = options.sessionIdleMilliseconds ??
      LIVE_SOURCE_LIMITS.sessionIdleMilliseconds;
    this.maximumSessions = options.sessions ?? LIVE_SOURCE_LIMITS.sessions;
  }

  listSessions(): readonly ListedLiveSourceSession[] {
    this.assertOpen();
    this.pruneExpired();
    return [...this.sessions.values()]
      .sort((left, right) => right.lastSeenAt - left.lastSeenAt)
      .map(({ snapshot }) => ({
        sourceId: snapshot.sourceId,
        utf8Bytes: snapshot.utf8Bytes,
        buildStatus: snapshot.buildStatus,
        version: snapshot.version,
      }));
  }

  disconnect(sessionId: string): void {
    this.assertOpen();
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      return;
    }
    if (session.pendingPoll !== undefined) {
      const pending = session.pendingPoll;
      this.clearPendingPoll(session);
      pending.reject(new LiveSourceHubError("no-session"));
    }
    this.failCommands(session, new LiveSourceHubError("no-session"));
    this.sessions.delete(sessionId);
  }

  async readFresh(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<LiveSourceSnapshot> {
    const session = this.getSession(sessionId);
    return await this.enqueue(
      session,
      { commandId: randomUUID(), kind: "refresh-source" },
      signal,
    );
  }

  async replaceSource(
    sessionId: string,
    expectedVersion: LiveSourceVersion,
    source: string,
    signal?: AbortSignal,
  ): Promise<LiveSourceSnapshot> {
    assertLiveSource(source);
    const session = this.getSession(sessionId);
    if (!versionEquals(session.snapshot.version, expectedVersion)) {
      throw new LiveSourceHubError("conflict", session.snapshot.version);
    }
    if (
      source !== session.snapshot.source &&
      expectedVersion.revision >= Number.MAX_SAFE_INTEGER
    ) {
      throw new LiveSourceHubError("conflict", session.snapshot.version);
    }
    return await this.enqueue(
      session,
      {
        commandId: randomUUID(),
        kind: "replace-source",
        expectedRevision: expectedVersion.revision,
        source,
      },
      signal,
      expectedVersion,
      source,
    );
  }

  async poll(
    request: SourceControlPollRequest,
    signal: AbortSignal,
  ): Promise<SourceControlPollResponse> {
    this.assertOpen();
    this.pruneExpired();
    if (this.sessions.get(request.sessionId)?.pendingPoll !== undefined) {
      throw new LiveSourceHubError("poll-active");
    }
    const session = this.publish(request);
    if (request.completion !== undefined) {
      this.completeCommand(session, request.completion);
    }

    const immediate = this.takeNextCommand(session);
    if (immediate !== undefined) {
      return { ok: true, command: immediate };
    }

    const command = await new Promise<SourceControlCommand | null>((resolve, reject) => {
      const onAbort = (): void => {
        if (session.pendingPoll !== pending) {
          return;
        }
        this.clearPendingPoll(session);
        reject(new LiveSourceHubError("superseded"));
      };
      const timer = setTimeout(() => {
        if (session.pendingPoll !== pending) {
          return;
        }
        this.clearPendingPoll(session);
        resolve(null);
      }, this.pollMilliseconds);
      timer.unref();
      const pending: PendingPoll = { resolve, reject, timer, signal, onAbort };
      session.pendingPoll = pending;
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
      }
    });
    return { ok: true, command };
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const session of this.sessions.values()) {
      if (session.pendingPoll !== undefined) {
        const pending = session.pendingPoll;
        this.clearPendingPoll(session);
        pending.reject(new LiveSourceHubError("closed"));
      }
      this.failCommands(session, new LiveSourceHubError("closed"));
    }
    this.sessions.clear();
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new LiveSourceHubError("closed");
    }
  }

  private getSession(sessionId: string): SessionState {
    this.assertOpen();
    this.pruneExpired();
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      throw new LiveSourceHubError("no-session");
    }
    return session;
  }

  private publish(request: SourceControlPollRequest): SessionState {
    const nextSnapshot = snapshotFromPoll(request);
    let session = this.sessions.get(request.sessionId);
    if (session === undefined) {
      this.ensureSessionCapacity();
      session = {
        snapshot: nextSnapshot,
        lastSeenAt: Date.now(),
        queue: [],
        recentCommandIds: [],
      };
      this.sessions.set(request.sessionId, session);
      return session;
    }

    const current = session.snapshot;
    if (
      request.revision < current.version.revision ||
      (request.revision === current.version.revision &&
        nextSnapshot.source !== current.source)
    ) {
      throw new LiveSourceHubError("invalid-snapshot", current.version);
    }
    if (request.sourceId !== current.sourceId) {
      const completionMatchesInFlight = request.completion !== undefined &&
        session.inFlight?.command.commandId === request.completion.commandId;
      if (completionMatchesInFlight) {
        for (const record of session.queue.splice(0)) {
          this.finishRecord(record, new LiveSourceHubError("superseded"));
        }
      } else {
        this.failCommands(session, new LiveSourceHubError("superseded"));
      }
    }
    session.snapshot = nextSnapshot;
    session.lastSeenAt = Date.now();
    return session;
  }

  private ensureSessionCapacity(): void {
    this.pruneExpired();
    if (this.sessions.size < this.maximumSessions) {
      return;
    }
    const evictable = [...this.sessions.entries()]
      .filter(([, session]) =>
        session.pendingPoll === undefined && session.inFlight === undefined &&
        session.queue.length === 0
      )
      .sort((left, right) => left[1].lastSeenAt - right[1].lastSeenAt)[0];
    if (evictable === undefined) {
      throw new LiveSourceHubError("unavailable");
    }
    this.sessions.delete(evictable[0]);
  }

  private pruneExpired(): void {
    const cutoff = Date.now() - this.sessionIdleMilliseconds;
    for (const [sessionId, session] of this.sessions) {
      if (session.lastSeenAt >= cutoff || session.pendingPoll !== undefined) {
        continue;
      }
      this.failCommands(session, new LiveSourceHubError("no-session"));
      this.sessions.delete(sessionId);
    }
  }

  private enqueue(
    session: SessionState,
    command: SourceControlCommand,
    signal?: AbortSignal,
    expectedVersion?: LiveSourceVersion,
    replacementSource?: string,
  ): Promise<LiveSourceSnapshot> {
    if (session.queue.length + (session.inFlight === undefined ? 0 : 1) >=
      this.commandsPerSession) {
      return Promise.reject(new LiveSourceHubError("queue-full"));
    }

    return new Promise<LiveSourceSnapshot>((resolve, reject) => {
      let record: CommandRecord;
      const onAbort = (): void => {
        this.settleCommand(session, record, new LiveSourceHubError("superseded"));
      };
      const timer = setTimeout(() => {
        this.settleCommand(
          session,
          record,
          new LiveSourceHubError("command-timeout"),
        );
      }, this.commandMilliseconds);
      timer.unref();
      record = {
        command,
        sourceId: session.snapshot.sourceId,
        expectedVersion,
        replacementSource,
        resolve,
        reject,
        timer,
        signal,
        onAbort: signal === undefined ? undefined : onAbort,
        settled: false,
      };
      session.queue.push(record);
      if (signal !== undefined) {
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) {
          onAbort();
          return;
        }
      }
      this.dispatchPendingPoll(session);
    });
  }

  private takeNextCommand(session: SessionState): SourceControlCommand | undefined {
    if (session.inFlight !== undefined) {
      return session.inFlight.command;
    }
    while (session.queue.length > 0) {
      const record = session.queue.shift();
      if (record === undefined || record.settled) {
        continue;
      }
      if (record.sourceId !== session.snapshot.sourceId) {
        this.finishRecord(record, new LiveSourceHubError("superseded"));
        continue;
      }
      if (
        record.expectedVersion !== undefined &&
        !versionEquals(record.expectedVersion, session.snapshot.version)
      ) {
        this.finishRecord(
          record,
          new LiveSourceHubError("conflict", session.snapshot.version),
        );
        continue;
      }
      session.inFlight = record;
      return record.command;
    }
    return undefined;
  }

  private dispatchPendingPoll(session: SessionState): void {
    const pending = session.pendingPoll;
    if (pending === undefined) {
      return;
    }
    const command = this.takeNextCommand(session);
    if (command === undefined) {
      return;
    }
    this.clearPendingPoll(session);
    pending.resolve(command);
  }

  private completeCommand(
    session: SessionState,
    completion: SourceControlCompletion,
  ): void {
    if (session.recentCommandIds.includes(completion.commandId)) {
      return;
    }
    const record = session.inFlight;
    if (record === undefined) {
      this.rememberCommandId(session, completion.commandId);
      return;
    }
    if (record.command.commandId !== completion.commandId) {
      throw new LiveSourceHubError("invalid-snapshot", session.snapshot.version);
    }
    session.inFlight = undefined;
    this.rememberCommandId(session, completion.commandId);

    if (record.sourceId !== session.snapshot.sourceId) {
      this.finishRecord(record, new LiveSourceHubError("superseded"));
      return;
    }
    if (completion.status === "conflict") {
      this.finishRecord(
        record,
        new LiveSourceHubError("conflict", session.snapshot.version),
      );
      return;
    }
    if (completion.status === "superseded") {
      this.finishRecord(record, new LiveSourceHubError("superseded"));
      return;
    }
    if (record.command.kind === "replace-source") {
      const expectedRevision = record.command.expectedRevision;
      const requiredRevision = completion.status === "applied"
        ? expectedRevision + 1
        : expectedRevision;
      if (
        session.snapshot.source !== record.replacementSource ||
        session.snapshot.version.revision !== requiredRevision
      ) {
        this.finishRecord(
          record,
          new LiveSourceHubError("invalid-snapshot", session.snapshot.version),
        );
        return;
      }
    }
    this.finishRecord(record, undefined, session.snapshot);
  }

  private rememberCommandId(session: SessionState, commandId: string): void {
    if (session.recentCommandIds.includes(commandId)) {
      return;
    }
    session.recentCommandIds.push(commandId);
    if (session.recentCommandIds.length > this.commandsPerSession * 2) {
      session.recentCommandIds.shift();
    }
  }

  private settleCommand(
    session: SessionState,
    record: CommandRecord,
    error: Error,
  ): void {
    const queuedIndex = session.queue.indexOf(record);
    if (queuedIndex >= 0) {
      session.queue.splice(queuedIndex, 1);
    }
    if (session.inFlight === record) {
      session.inFlight = undefined;
      this.rememberCommandId(session, record.command.commandId);
    }
    this.finishRecord(record, error);
    this.dispatchPendingPoll(session);
  }

  private finishRecord(
    record: CommandRecord,
    error?: Error,
    snapshot?: LiveSourceSnapshot,
  ): void {
    if (record.settled) {
      return;
    }
    record.settled = true;
    clearTimeout(record.timer);
    if (record.signal !== undefined && record.onAbort !== undefined) {
      record.signal.removeEventListener("abort", record.onAbort);
    }
    if (error !== undefined) {
      record.reject(error);
    } else if (snapshot !== undefined) {
      record.resolve(snapshot);
    }
  }

  private failCommands(session: SessionState, error: Error): void {
    if (session.inFlight !== undefined) {
      const record = session.inFlight;
      session.inFlight = undefined;
      this.rememberCommandId(session, record.command.commandId);
      this.finishRecord(record, error);
    }
    for (const record of session.queue.splice(0)) {
      this.finishRecord(record, error);
    }
  }

  private clearPendingPoll(session: SessionState): void {
    const pending = session.pendingPoll;
    if (pending === undefined) {
      return;
    }
    session.pendingPoll = undefined;
    clearTimeout(pending.timer);
    pending.signal.removeEventListener("abort", pending.onAbort);
  }
}
