export interface WorkspaceFileEntry {
  readonly path: string;
  readonly sha256: string;
}

export interface WorkspaceEvent {
  readonly kind: "created" | "modified" | "deleted";
  readonly path: string;
  readonly sha256?: string;
}

export interface WorkspaceTimer {
  setTimeout(callback: () => void, delay: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface WorkspaceClientOptions {
  readonly fetch: typeof fetch;
  readonly timer: WorkspaceTimer;
  readonly requestTimer?: WorkspaceTimer;
  readonly filesEndpoint?: string;
  readonly readEndpoint?: string;
  readonly saveEndpoint?: string;
  readonly eventsEndpoint?: string;
  readonly initialRetryMilliseconds?: number;
  readonly maximumRetryMilliseconds?: number;
  readonly requestMilliseconds?: number;
  readonly eventsRequestMilliseconds?: number;
  onError?(error: unknown): void;
}

export interface WorkspaceClient {
  listFiles(): Promise<{ files: readonly WorkspaceFileEntry[]; cursor: number }>;
  readFile(path: string): Promise<{ path: string; source: string; sha256: string }>;
  saveFile(path: string, source: string): Promise<{ path: string; sha256: string }>;
  startEvents(
    cursor: number,
    onEvents: (events: readonly WorkspaceEvent[]) => void,
    onReset: () => void,
  ): void;
  dispose(): void;
}

const EVENT_KINDS = new Set<WorkspaceEvent["kind"]>([
  "created",
  "modified",
  "deleted",
]);

export class WorkspaceHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "WorkspaceHttpError";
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

function parseConfig(value: unknown): { enabled: boolean } {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["enabled"]) ||
    typeof value.enabled !== "boolean"
  ) {
    throw new TypeError("Workspace config returned an invalid response.");
  }
  return { enabled: value.enabled };
}

function parseCursor(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new TypeError("A workspace cursor must be a non-negative safe integer.");
  }
  return value as number;
}

function parseFileEntry(value: unknown): WorkspaceFileEntry {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["path", "sha256"]) ||
    typeof value.path !== "string" ||
    typeof value.sha256 !== "string"
  ) {
    throw new TypeError("A workspace file entry must carry a path and sha256.");
  }
  return { path: value.path, sha256: value.sha256 };
}

function parseFilesResponse(
  value: unknown,
): { files: readonly WorkspaceFileEntry[]; cursor: number } {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["files", "cursor"]) ||
    !Array.isArray(value.files)
  ) {
    throw new TypeError("Workspace files returned an invalid response.");
  }
  return {
    files: value.files.map(parseFileEntry),
    cursor: parseCursor(value.cursor),
  };
}

function parseReadResponse(
  value: unknown,
): { path: string; source: string; sha256: string } {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["path", "source", "sha256"]) ||
    typeof value.path !== "string" ||
    typeof value.source !== "string" ||
    typeof value.sha256 !== "string"
  ) {
    throw new TypeError("Workspace read returned an invalid response.");
  }
  return { path: value.path, source: value.source, sha256: value.sha256 };
}

function parseSaveResponse(value: unknown): { path: string; sha256: string } {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["path", "sha256"]) ||
    typeof value.path !== "string" ||
    typeof value.sha256 !== "string"
  ) {
    throw new TypeError("Workspace save returned an invalid response.");
  }
  return { path: value.path, sha256: value.sha256 };
}

function parseEvent(value: unknown): WorkspaceEvent {
  if (
    !isRecord(value) ||
    typeof value.kind !== "string" ||
    !EVENT_KINDS.has(value.kind as WorkspaceEvent["kind"]) ||
    typeof value.path !== "string"
  ) {
    throw new TypeError("A workspace event must carry a kind and path.");
  }
  if (value.kind === "deleted") {
    if (!hasExactKeys(value, ["kind", "path"])) {
      throw new TypeError("A deleted workspace event must not carry a sha256.");
    }
    return { kind: "deleted", path: value.path };
  }
  if (!hasExactKeys(value, ["kind", "path", "sha256"]) || typeof value.sha256 !== "string") {
    throw new TypeError("A created or modified workspace event must carry a sha256.");
  }
  return {
    kind: value.kind as "created" | "modified",
    path: value.path,
    sha256: value.sha256,
  };
}

type EventsResponse =
  | { readonly reset: true; readonly cursor: number }
  | { readonly reset: false; readonly cursor: number; readonly events: readonly WorkspaceEvent[] };

function parseEventsResponse(value: unknown): EventsResponse {
  if (!isRecord(value)) {
    throw new TypeError("Workspace events returned an invalid response.");
  }
  if (value.reset === true) {
    if (!hasExactKeys(value, ["reset", "cursor"])) {
      throw new TypeError("Workspace events returned an invalid reset response.");
    }
    return { reset: true, cursor: parseCursor(value.cursor) };
  }
  if (!hasExactKeys(value, ["cursor", "events"]) || !Array.isArray(value.events)) {
    throw new TypeError("Workspace events returned an invalid response.");
  }
  return {
    reset: false,
    cursor: parseCursor(value.cursor),
    events: value.events.map(parseEvent),
  };
}

export function fetchWorkspaceConfig(
  fetchFn: typeof fetch = globalThis.fetch,
  endpoint = "/api/workspace/config",
): Promise<{ enabled: boolean }> {
  if (typeof fetchFn !== "function") {
    return Promise.resolve({ enabled: false });
  }
  return fetchFn(endpoint, {
    method: "GET",
    headers: { accept: "application/json" },
  }).then(async (response) => {
    if (!response.ok) {
      throw new WorkspaceHttpError(
        response.status,
        `Workspace config failed with HTTP ${response.status}.`,
      );
    }
    return parseConfig(await response.json());
  });
}

export function createWorkspaceClient(
  options: WorkspaceClientOptions,
): WorkspaceClient {
  const filesEndpoint = options.filesEndpoint ?? "/api/workspace/files";
  const readEndpoint = options.readEndpoint ?? "/api/workspace/read";
  const saveEndpoint = options.saveEndpoint ?? "/api/workspace/save";
  const eventsEndpoint = options.eventsEndpoint ?? "/api/workspace/events";
  const requestTimer = options.requestTimer ?? options.timer;
  const initialRetryMilliseconds = options.initialRetryMilliseconds ?? 250;
  const maximumRetryMilliseconds = options.maximumRetryMilliseconds ?? 5_000;
  const requestMilliseconds = options.requestMilliseconds ?? 10_000;
  const eventsRequestMilliseconds = options.eventsRequestMilliseconds ?? 30_000;
  if (
    !Number.isFinite(initialRetryMilliseconds) ||
    initialRetryMilliseconds < 0 ||
    !Number.isFinite(maximumRetryMilliseconds) ||
    maximumRetryMilliseconds < initialRetryMilliseconds ||
    !Number.isFinite(requestMilliseconds) ||
    requestMilliseconds <= 0 ||
    !Number.isFinite(eventsRequestMilliseconds) ||
    eventsRequestMilliseconds <= 0
  ) {
    throw new RangeError("Workspace retry and request deadlines must be finite and ordered.");
  }

  let disposed = false;
  let generation = 0;
  let eventsController: AbortController | undefined;
  let eventsDeadlineHandle: unknown;
  let retryHandle: unknown;
  let retryAttempt = 0;
  let eventsStarted = false;

  const fail = (error: unknown): void => {
    if (!disposed) options.onError?.(error);
  };

  // One-shot controllers are tracked so dispose() aborts in-flight
  // listFiles/readFile/saveFile requests; without this a file-open resolving
  // after unmount would dispatch into a torn-down session.
  const oneShotControllers = new Set<AbortController>();

  // A one-shot JSON request with its own abort deadline; rejects on HTTP or
  // deadline failure so the caller (App) can surface it. The long-poll loop
  // below owns its own request lifecycle and never routes through here.
  const requestJson = async (
    endpoint: string,
    init: RequestInit,
    deadline: number,
  ): Promise<unknown> => {
    if (disposed) {
      throw new Error(`Workspace request to ${endpoint} after dispose.`);
    }
    const controller = new AbortController();
    oneShotControllers.add(controller);
    let timedOut = false;
    const handle = requestTimer.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, deadline);
    try {
      const response = await options.fetch(endpoint, {
        ...init,
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new WorkspaceHttpError(
          response.status,
          `Workspace request to ${endpoint} failed with HTTP ${response.status}.`,
        );
      }
      return await response.json();
    } catch (error) {
      if (timedOut) {
        throw new Error(`Workspace request to ${endpoint} timed out.`);
      }
      throw error;
    } finally {
      oneShotControllers.delete(controller);
      requestTimer.clearTimeout(handle);
    }
  };

  const listFiles = async (): Promise<{
    files: readonly WorkspaceFileEntry[];
    cursor: number;
  }> => {
    const body = await requestJson(
      filesEndpoint,
      { method: "GET", headers: { accept: "application/json" } },
      requestMilliseconds,
    );
    return parseFilesResponse(body);
  };

  const readFile = async (
    path: string,
  ): Promise<{ path: string; source: string; sha256: string }> => {
    const body = await requestJson(
      readEndpoint,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path }),
      },
      requestMilliseconds,
    );
    return parseReadResponse(body);
  };

  const saveFile = async (
    path: string,
    source: string,
  ): Promise<{ path: string; sha256: string }> => {
    const body = await requestJson(
      saveEndpoint,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path, source }),
      },
      requestMilliseconds,
    );
    return parseSaveResponse(body);
  };

  const clearRetry = (): void => {
    if (retryHandle !== undefined) {
      options.timer.clearTimeout(retryHandle);
      retryHandle = undefined;
    }
  };

  const clearEventsDeadline = (): void => {
    if (eventsDeadlineHandle !== undefined) {
      requestTimer.clearTimeout(eventsDeadlineHandle);
      eventsDeadlineHandle = undefined;
    }
  };

  const scheduleRetry = (callback: () => void): void => {
    retryAttempt += 1;
    const exponent = Math.min(retryAttempt - 1, 30);
    const delay = Math.min(
      initialRetryMilliseconds * 2 ** exponent,
      maximumRetryMilliseconds,
    );
    retryHandle = options.timer.setTimeout(() => {
      retryHandle = undefined;
      callback();
    }, delay);
  };

  const startEvents = (
    cursor: number,
    onEvents: (events: readonly WorkspaceEvent[]) => void,
    onReset: () => void,
  ): void => {
    if (eventsStarted) return;
    eventsStarted = true;

    const poll = (fromCursor: number): void => {
      if (disposed) return;
      clearRetry();
      generation += 1;
      const requestGeneration = generation;
      const controller = new AbortController();
      let timedOut = false;
      eventsController = controller;
      eventsDeadlineHandle = requestTimer.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, eventsRequestMilliseconds);

      void options.fetch(eventsEndpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cursor: fromCursor }),
        signal: controller.signal,
      }).then(async (response) => {
        if (!response.ok) {
          throw new WorkspaceHttpError(
            response.status,
            `Workspace events failed with HTTP ${response.status}.`,
          );
        }
        return parseEventsResponse(await response.json());
      }).then((response) => {
        clearEventsDeadline();
        if (disposed || requestGeneration !== generation) return;
        eventsController = undefined;
        retryAttempt = 0;
        if (response.reset) {
          onReset();
          poll(response.cursor);
          return;
        }
        if (response.events.length > 0) {
          onEvents(response.events);
        }
        poll(response.cursor);
      }).catch((error: unknown) => {
        clearEventsDeadline();
        if (disposed || requestGeneration !== generation) return;
        eventsController = undefined;
        fail(timedOut ? new Error("Workspace events timed out.") : error);
        scheduleRetry(() => poll(fromCursor));
      });
    };

    poll(cursor);
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    generation += 1;
    clearRetry();
    clearEventsDeadline();
    eventsController?.abort();
    eventsController = undefined;
    for (const controller of [...oneShotControllers]) {
      controller.abort();
    }
    oneShotControllers.clear();
  };

  return { listFiles, readFile, saveFile, startEvents, dispose };
}
