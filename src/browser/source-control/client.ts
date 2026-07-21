import type {
  SourceControlCompletion,
  SourceControlCompletionStatus,
} from "../state/types.js";

export type SourceControlBuildStatus =
  | "idle"
  | "compiling"
  | "awaiting-geometry"
  | "invalid"
  | "operation-failed"
  | "ready";

export interface SourceControlSnapshot {
  readonly revision: number;
  readonly source: string;
  readonly buildStatus: SourceControlBuildStatus;
  readonly completion?: SourceControlCompletion;
}

export interface SourceControlPollRequest extends SourceControlSnapshot {
  readonly sessionId: string;
  readonly sourceId: string;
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

export type SourceControlConnectionStatus =
  | "checking"
  | "disabled"
  | "connected"
  | "retrying"
  | "error";

export interface SourceControlTimer {
  setTimeout(callback: () => void, delay: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface SourceControlClientOptions {
  readonly sessionId: string;
  readonly sourceId: string;
  readonly fetch: typeof fetch;
  readonly timer: SourceControlTimer;
  readonly requestTimer?: SourceControlTimer;
  readonly configEndpoint?: string;
  readonly pollEndpoint?: string;
  readonly disconnectEndpoint?: string;
  readonly initialRetryMilliseconds?: number;
  readonly maximumRetryMilliseconds?: number;
  readonly configRequestMilliseconds?: number;
  readonly pollRequestMilliseconds?: number;
  onCommand(command: SourceControlCommand): void;
  onCompletionAcknowledged(commandId: string): void;
  onError?(error: unknown): void;
  onStatusChange?(status: SourceControlConnectionStatus): void;
}

export interface SourceControlClient {
  publish(snapshot: SourceControlSnapshot): void;
  dispose(): void;
}

interface CryptoRandom {
  randomUUID?(): string;
  getRandomValues<T extends Exclude<BufferSource, ArrayBuffer>>(array: T): T;
}

const COMPLETION_STATUSES = new Set<SourceControlCompletionStatus>([
  "applied",
  "unchanged",
  "conflict",
  "superseded",
]);

class SourceControlHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "SourceControlHttpError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  return actual.length === sortedExpected.length &&
    actual.every((key, index) => key === sortedExpected[index]);
}

function parseConfig(value: unknown): boolean {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["enabled"]) ||
    typeof value.enabled !== "boolean"
  ) {
    throw new TypeError("Source-control config returned an invalid response.");
  }
  return value.enabled;
}

function parseCommand(value: unknown): SourceControlCommand | null {
  if (value === null) return null;
  if (!isRecord(value) || typeof value.commandId !== "string") {
    throw new TypeError("Source-control poll returned an invalid command.");
  }
  if (
    value.kind === "refresh-source" &&
    hasExactKeys(value, ["commandId", "kind"])
  ) {
    return { commandId: value.commandId, kind: value.kind };
  }
  if (
    value.kind === "replace-source" &&
    hasExactKeys(value, ["commandId", "kind", "expectedRevision", "source"]) &&
    Number.isSafeInteger(value.expectedRevision) &&
    (value.expectedRevision as number) >= 0 &&
    typeof value.source === "string"
  ) {
    return {
      commandId: value.commandId,
      kind: value.kind,
      expectedRevision: value.expectedRevision as number,
      source: value.source,
    };
  }
  throw new TypeError("Source-control poll returned an invalid command.");
}

function parsePollResponse(value: unknown): SourceControlPollResponse {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["ok", "command"]) ||
    value.ok !== true
  ) {
    throw new TypeError("Source-control poll returned an invalid response.");
  }
  return { ok: true, command: parseCommand(value.command) };
}

function assertSnapshot(snapshot: SourceControlSnapshot): void {
  if (!Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0) {
    throw new RangeError("A source-control revision must be a non-negative safe integer.");
  }
  if (
    snapshot.completion !== undefined &&
    (!COMPLETION_STATUSES.has(snapshot.completion.status) ||
      snapshot.completion.commandId === "")
  ) {
    throw new TypeError("A source-control completion must identify a command and valid status.");
  }
}

function sameSnapshot(
  left: SourceControlSnapshot | undefined,
  right: SourceControlSnapshot,
): boolean {
  return left?.revision === right.revision &&
    left.source === right.source &&
    left.buildStatus === right.buildStatus &&
    left.completion?.commandId === right.completion?.commandId &&
    left.completion?.status === right.completion?.status;
}

function pollRequest(
  sessionId: string,
  sourceId: string,
  snapshot: SourceControlSnapshot,
): SourceControlPollRequest {
  const base = {
    sessionId,
    sourceId,
    revision: snapshot.revision,
    source: snapshot.source,
    buildStatus: snapshot.buildStatus,
  };
  return snapshot.completion === undefined
    ? base
    : {
        ...base,
        completion: {
          commandId: snapshot.completion.commandId,
          status: snapshot.completion.status,
        },
      };
}

export function createSourceControlSessionId(
  cryptoObject: CryptoRandom = globalThis.crypto,
): string {
  if (typeof cryptoObject.randomUUID === "function") {
    return cryptoObject.randomUUID();
  }
  const bytes = cryptoObject.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] as number & 0x0f) | 0x40;
  bytes[8] = (bytes[8] as number & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"));
  return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10).join("")}`;
}

export function createSourceControlClient(
  options: SourceControlClientOptions,
): SourceControlClient {
  const configEndpoint = options.configEndpoint ?? "/api/source-control/config";
  const pollEndpoint = options.pollEndpoint ?? "/api/source-control/poll";
  const disconnectEndpoint = options.disconnectEndpoint ??
    "/api/source-control/disconnect";
  const requestTimer = options.requestTimer ?? options.timer;
  const initialRetryMilliseconds = options.initialRetryMilliseconds ?? 250;
  const maximumRetryMilliseconds = options.maximumRetryMilliseconds ?? 5_000;
  const configRequestMilliseconds = options.configRequestMilliseconds ?? 5_000;
  const pollRequestMilliseconds = options.pollRequestMilliseconds ?? 30_000;
  if (
    !Number.isFinite(initialRetryMilliseconds) ||
    initialRetryMilliseconds < 0 ||
    !Number.isFinite(maximumRetryMilliseconds) ||
    maximumRetryMilliseconds < initialRetryMilliseconds ||
    !Number.isFinite(configRequestMilliseconds) ||
    configRequestMilliseconds <= 0 ||
    !Number.isFinite(pollRequestMilliseconds) ||
    pollRequestMilliseconds <= 0
  ) {
    throw new RangeError("Source-control retry and request deadlines must be finite and ordered.");
  }

  let disposed = false;
  let enabled = false;
  let latest: SourceControlSnapshot | undefined;
  let pollController: AbortController | undefined;
  let configController: AbortController | undefined;
  let pollDeadlineHandle: unknown;
  let configDeadlineHandle: unknown;
  let retryHandle: unknown;
  let retryAttempt = 0;
  let generation = 0;
  let awaitingPublish = false;
  let refreshCompletion: SourceControlCompletion | undefined;
  let blockedSnapshot: SourceControlSnapshot | undefined;

  const setStatus = (status: SourceControlConnectionStatus): void => {
    if (!disposed) options.onStatusChange?.(status);
  };

  const clearRetry = (): void => {
    if (retryHandle !== undefined) {
      options.timer.clearTimeout(retryHandle);
      retryHandle = undefined;
    }
  };

  const clearPollDeadline = (): void => {
    if (pollDeadlineHandle !== undefined) {
      requestTimer.clearTimeout(pollDeadlineHandle);
      pollDeadlineHandle = undefined;
    }
  };

  const clearConfigDeadline = (): void => {
    if (configDeadlineHandle !== undefined) {
      requestTimer.clearTimeout(configDeadlineHandle);
      configDeadlineHandle = undefined;
    }
  };

  const cancelPoll = (): void => {
    generation += 1;
    clearPollDeadline();
    pollController?.abort();
    pollController = undefined;
  };

  const fail = (error: unknown): void => {
    if (!disposed) options.onError?.(error);
  };

  const scheduleRetry = (callback: () => void): void => {
    retryAttempt += 1;
    const exponent = Math.min(retryAttempt - 1, 30);
    const delay = Math.min(
      initialRetryMilliseconds * 2 ** exponent,
      maximumRetryMilliseconds,
    );
    setStatus("retrying");
    retryHandle = options.timer.setTimeout(() => {
      retryHandle = undefined;
      callback();
    }, delay);
  };

  const startPoll = (): void => {
    if (
      disposed || !enabled || latest === undefined || awaitingPublish ||
      (blockedSnapshot?.revision === latest.revision &&
        blockedSnapshot.source === latest.source)
    ) return;
    clearRetry();
    cancelPoll();
    const snapshot = refreshCompletion === undefined || latest.completion !== undefined
      ? latest
      : { ...latest, completion: refreshCompletion };
    const requestGeneration = generation;
    const controller = new AbortController();
    let requestTimedOut = false;
    pollController = controller;
    pollDeadlineHandle = requestTimer.setTimeout(() => {
      requestTimedOut = true;
      controller.abort();
    }, pollRequestMilliseconds);
    setStatus("connected");

    void options.fetch(pollEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(pollRequest(options.sessionId, options.sourceId, snapshot)),
      signal: controller.signal,
    }).then(async (response) => {
      if (!response.ok) {
        throw new SourceControlHttpError(
          response.status,
          `Source-control poll failed with HTTP ${response.status}.`,
        );
      }
      return parsePollResponse(await response.json());
    }).then((response) => {
      clearPollDeadline();
      if (
        disposed ||
        controller.signal.aborted ||
        requestGeneration !== generation
      ) {
        return;
      }
      pollController = undefined;
      retryAttempt = 0;
      blockedSnapshot = undefined;

      if (snapshot.completion !== undefined) {
        if (snapshot.completion.commandId === refreshCompletion?.commandId) {
          refreshCompletion = undefined;
        } else {
          awaitingPublish = true;
          options.onCompletionAcknowledged(snapshot.completion.commandId);
        }
      }
      if (response.command?.kind === "replace-source") {
        awaitingPublish = true;
        options.onCommand(response.command);
      } else {
        if (response.command?.kind === "refresh-source") {
          refreshCompletion = {
            commandId: response.command.commandId,
            status: "unchanged",
          };
        }
        if (!awaitingPublish) startPoll();
      }
    }).catch((error: unknown) => {
      clearPollDeadline();
      if (
        disposed ||
        (controller.signal.aborted && !requestTimedOut) ||
        requestGeneration !== generation
      ) {
        return;
      }
      pollController = undefined;
      const failure = requestTimedOut
        ? new Error("Source-control poll timed out.")
        : error;
      fail(failure);
      if (
        failure instanceof SourceControlHttpError &&
        [400, 401, 403, 404, 413].includes(failure.status)
      ) {
        blockedSnapshot = snapshot;
        setStatus("error");
        return;
      }
      scheduleRetry(startPoll);
    });
  };

  const startConfig = (): void => {
    if (disposed) return;
    clearRetry();
    clearConfigDeadline();
    configController?.abort();
    const controller = new AbortController();
    let requestTimedOut = false;
    configController = controller;
    configDeadlineHandle = requestTimer.setTimeout(() => {
      requestTimedOut = true;
      controller.abort();
    }, configRequestMilliseconds);
    setStatus(retryAttempt === 0 ? "checking" : "retrying");
    void options.fetch(configEndpoint, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: controller.signal,
    }).then(async (response) => {
      if (!response.ok) {
        throw new Error(`Source-control config failed with HTTP ${response.status}.`);
      }
      return parseConfig(await response.json());
    }).then((isEnabled) => {
      clearConfigDeadline();
      if (disposed || controller.signal.aborted) return;
      configController = undefined;
      enabled = isEnabled;
      retryAttempt = 0;
      if (!enabled) {
        setStatus("disabled");
        return;
      }
      startPoll();
    }).catch((error: unknown) => {
      clearConfigDeadline();
      if (disposed || (controller.signal.aborted && !requestTimedOut)) return;
      configController = undefined;
      fail(requestTimedOut ? new Error("Source-control config timed out.") : error);
      scheduleRetry(startConfig);
    });
  };

  startConfig();

  const publish = (snapshot: SourceControlSnapshot): void => {
    assertSnapshot(snapshot);
    if (disposed || sameSnapshot(latest, snapshot)) return;
    const previous = latest;
    const requiresRestart = previous === undefined ||
      previous.revision !== snapshot.revision ||
      previous.source !== snapshot.source ||
      previous.buildStatus !== snapshot.buildStatus ||
      previous.completion?.commandId !== snapshot.completion?.commandId ||
      previous.completion?.status !== snapshot.completion?.status;
    if (
      blockedSnapshot !== undefined &&
      (blockedSnapshot.revision !== snapshot.revision ||
        blockedSnapshot.source !== snapshot.source)
    ) {
      blockedSnapshot = undefined;
    }
    latest = snapshot;
    awaitingPublish = false;
    if (enabled && (pollController === undefined || requiresRestart)) {
      startPoll();
    }
  };

  const dispose = (): void => {
    if (disposed) return;
    const shouldDisconnect = enabled && latest !== undefined;
    disposed = true;
    clearRetry();
    cancelPoll();
    clearConfigDeadline();
    configController?.abort();
    configController = undefined;
    if (shouldDisconnect) {
      void options.fetch(disconnectEndpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: options.sessionId }),
        keepalive: true,
      }).catch(() => undefined);
    }
  };

  return { dispose, publish };
}
