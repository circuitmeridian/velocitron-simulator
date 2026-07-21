import { describe, expect, it, vi } from "vitest";

import {
  createWorkspaceClient,
  fetchWorkspaceConfig,
  WorkspaceHttpError,
  type WorkspaceEvent,
  type WorkspaceTimer,
} from "../../../src/browser/workspace/client.js";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

interface FetchCall {
  readonly input: RequestInfo | URL;
  readonly init: RequestInit | undefined;
  readonly result: ReturnType<typeof deferred<Response>>;
}

class FetchHarness {
  readonly calls: FetchCall[] = [];
  readonly fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const result = deferred<Response>();
    this.calls.push({ input, init, result });
    return result.promise;
  }) as unknown as typeof fetch;

  respond(index: number, value: unknown, status = 200): void {
    this.calls[index]?.result.resolve(new Response(JSON.stringify(value), {
      headers: { "content-type": "application/json" },
      status,
    }));
  }

  reject(index: number, error: unknown): void {
    this.calls[index]?.result.reject(error);
  }
}

class ManualTimer implements WorkspaceTimer {
  readonly delays: number[] = [];
  private nextHandle = 1;
  private readonly callbacks = new Map<number, () => void>();

  setTimeout(callback: () => void, delay: number): number {
    const handle = this.nextHandle;
    this.nextHandle += 1;
    this.delays.push(delay);
    this.callbacks.set(handle, callback);
    return handle;
  }

  clearTimeout(handle: unknown): void {
    this.callbacks.delete(handle as number);
  }

  runNext(): void {
    const entry = this.callbacks.entries().next().value as
      | [number, () => void]
      | undefined;
    if (entry === undefined) throw new Error("No timer is pending.");
    this.callbacks.delete(entry[0]);
    entry[1]();
  }

  get pending(): number {
    return this.callbacks.size;
  }
}

async function flushPromises(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function createHarnessClient(overrides: Partial<Parameters<typeof createWorkspaceClient>[0]> = {}) {
  const fetchHarness = new FetchHarness();
  const timer = new ManualTimer();
  const requestTimer = new ManualTimer();
  const errors = vi.fn();
  const client = createWorkspaceClient({
    fetch: fetchHarness.fetch,
    timer,
    requestTimer,
    initialRetryMilliseconds: 10,
    maximumRetryMilliseconds: 20,
    onError: errors,
    ...overrides,
  });
  return { client, errors, fetchHarness, requestTimer, timer };
}

describe("browser workspace client", () => {
  it("reads the enabled flag from the config endpoint", async () => {
    // given: a fetch that reports the workspace enabled
    const fetchHarness = new FetchHarness();

    // when: config is requested
    const configPromise = fetchWorkspaceConfig(fetchHarness.fetch);
    fetchHarness.respond(0, { enabled: true });

    // then: the endpoint is a GET and the flag is surfaced
    await expect(configPromise).resolves.toEqual({ enabled: true });
    expect(fetchHarness.calls[0]?.input).toBe("/api/workspace/config");
    expect(fetchHarness.calls[0]?.init).toMatchObject({ method: "GET" });
  });

  it("reports disabled when no fetch implementation is available", async () => {
    // given: an environment without a global fetch
    vi.stubGlobal("fetch", undefined);
    try {
      // when/then: config resolves disabled rather than throwing
      await expect(fetchWorkspaceConfig()).resolves.toEqual({ enabled: false });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("lists files and posts a read for exact source and sha", async () => {
    // given: a connected client
    const { client, fetchHarness } = createHarnessClient();

    // when: files are listed
    const listing = client.listFiles();
    fetchHarness.respond(0, {
      files: [
        { path: "b.petrinet", sha256: "sha-b" },
        { path: "a.petrinet", sha256: "sha-a" },
      ],
      cursor: 7,
    });

    // then: the parsed listing preserves server order and the cursor
    await expect(listing).resolves.toEqual({
      files: [
        { path: "b.petrinet", sha256: "sha-b" },
        { path: "a.petrinet", sha256: "sha-a" },
      ],
      cursor: 7,
    });
    expect(fetchHarness.calls[0]?.input).toBe("/api/workspace/files");

    // when: a file is read
    const read = client.readFile("a.petrinet");
    const readBody = JSON.parse(fetchHarness.calls[1]?.init?.body as string);
    fetchHarness.respond(1, {
      path: "a.petrinet",
      source: "net A {\r\n}\r\n",
      sha256: "sha-a",
    });

    // then: the exact path is posted and exact source returned
    expect(readBody).toEqual({ path: "a.petrinet" });
    await expect(read).resolves.toEqual({
      path: "a.petrinet",
      source: "net A {\r\n}\r\n",
      sha256: "sha-a",
    });
  });

  it("posts a save and surfaces a missing-file save as an HTTP 404 error", async () => {
    // given: a connected client
    const { client, fetchHarness } = createHarnessClient();

    // when: a save succeeds
    const save = client.saveFile("a.petrinet", "net A {}\n");
    const saveBody = JSON.parse(fetchHarness.calls[0]?.init?.body as string);
    fetchHarness.respond(0, { path: "a.petrinet", sha256: "sha-next" });

    // then: the exact path and source are posted and the written sha returned
    expect(saveBody).toEqual({ path: "a.petrinet", source: "net A {}\n" });
    await expect(save).resolves.toEqual({ path: "a.petrinet", sha256: "sha-next" });

    // when: a save targets a file that no longer exists
    const missing = client.saveFile("gone.petrinet", "net G {}\n");
    fetchHarness.respond(1, { error: "file-missing" }, 404);

    // then: the rejection carries the 404 status so callers can stop autosaving
    await expect(missing).rejects.toBeInstanceOf(WorkspaceHttpError);
    await missing.catch((error: unknown) => {
      expect((error as WorkspaceHttpError).status).toBe(404);
    });
  });

  it("times out a stalled request via its own deadline", async () => {
    // given: a client with a half-open list request
    const { client, fetchHarness, requestTimer } = createHarnessClient();
    const listing = client.listFiles();

    // when: the request deadline elapses
    requestTimer.runNext();
    fetchHarness.reject(0, new DOMException("aborted", "AbortError"));

    // then: the timeout is surfaced to the caller
    await expect(listing).rejects.toThrow("timed out");
  });

  it("drains events across polls and advances the cursor each round", async () => {
    // given: a connected client streaming events from cursor 3
    const { client, fetchHarness } = createHarnessClient();
    const batches: WorkspaceEvent[][] = [];
    client.startEvents(3, (events) => batches.push([...events]), vi.fn());

    // then: the first poll carries the starting cursor
    expect(JSON.parse(fetchHarness.calls[0]?.init?.body as string)).toEqual({
      cursor: 3,
    });

    // when: the poll returns one modification
    fetchHarness.respond(0, {
      cursor: 4,
      events: [{ kind: "modified", path: "a.petrinet", sha256: "sha-2" }],
    });
    await flushPromises();

    // then: the batch is delivered and the next poll resumes from the new cursor
    expect(batches).toEqual([
      [{ kind: "modified", path: "a.petrinet", sha256: "sha-2" }],
    ]);
    expect(JSON.parse(fetchHarness.calls[1]?.init?.body as string)).toEqual({
      cursor: 4,
    });

    // when: an empty poll returns
    fetchHarness.respond(1, { cursor: 4, events: [] });
    await flushPromises();

    // then: no batch is delivered and polling continues from the same cursor
    expect(batches).toHaveLength(1);
    expect(JSON.parse(fetchHarness.calls[2]?.init?.body as string)).toEqual({
      cursor: 4,
    });
  });

  it("routes a reset response to onReset and resumes from the reset cursor", async () => {
    // given: a client polling from a stale cursor
    const { client, fetchHarness } = createHarnessClient();
    const onEvents = vi.fn();
    const onReset = vi.fn();
    client.startEvents(1, onEvents, onReset);

    // when: the server reports the cursor fell out of the retained ring
    fetchHarness.respond(0, { reset: true, cursor: 90 });
    await flushPromises();

    // then: the app is told to resync and polling resumes from the fresh cursor
    expect(onReset).toHaveBeenCalledOnce();
    expect(onEvents).not.toHaveBeenCalled();
    expect(JSON.parse(fetchHarness.calls[1]?.init?.body as string)).toEqual({
      cursor: 90,
    });
  });

  it("retries a failed event poll with capped exponential backoff", async () => {
    // given: a connected client streaming events
    const { client, errors, fetchHarness, timer } = createHarnessClient();
    client.startEvents(0, vi.fn(), vi.fn());

    // when: three consecutive event polls fail
    fetchHarness.reject(0, new Error("offline one"));
    await flushPromises();
    timer.runNext();
    fetchHarness.reject(1, new Error("offline two"));
    await flushPromises();
    timer.runNext();
    fetchHarness.reject(2, new Error("offline three"));
    await flushPromises();

    // then: retries stay bounded and each failure is surfaced without parallel polls
    expect(timer.delays).toEqual([10, 20, 20]);
    expect(timer.pending).toBe(1);
    expect(errors).toHaveBeenCalledTimes(3);
  });

  it("aborts an in-flight poll and suppresses callbacks after disposal", async () => {
    // given: a connected client with one active event poll
    const { client, errors, fetchHarness } = createHarnessClient();
    const onEvents = vi.fn();
    client.startEvents(0, onEvents, vi.fn());
    const signal = fetchHarness.calls[0]?.init?.signal as AbortSignal;

    // when: the client is disposed before the poll responds
    client.dispose();
    fetchHarness.respond(0, {
      cursor: 1,
      events: [{ kind: "created", path: "late.petrinet", sha256: "sha" }],
    });
    await flushPromises();

    // then: the poll is aborted and no late event, error, or retry escapes
    expect(signal.aborted).toBe(true);
    expect(onEvents).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
    expect(fetchHarness.calls).toHaveLength(1);
  });

  it("aborts an in-flight one-shot read on disposal and refuses later requests", async () => {
    // given: a file read held open by the transport
    const { client, fetchHarness } = createHarnessClient();
    const read = client.readFile("a.petrinet");
    await flushPromises();
    const signal = fetchHarness.calls[0]?.init?.signal;
    expect(signal).toBeDefined();
    signal?.addEventListener("abort", () => {
      fetchHarness.reject(0, new DOMException("Aborted", "AbortError"));
    });

    // when: the client is disposed while the read is in flight
    client.dispose();

    // then: the pending read rejects instead of resolving into a torn-down session
    await expect(read).rejects.toThrow();
    // and: one-shot requests after disposal are refused outright
    await expect(client.listFiles()).rejects.toThrow(/after dispose/u);
  });

  it("ignores a second startEvents registration", async () => {
    // given: a client already streaming events
    const { client, fetchHarness } = createHarnessClient();
    client.startEvents(0, vi.fn(), vi.fn());

    // when: startEvents is called again
    client.startEvents(5, vi.fn(), vi.fn());
    await flushPromises();

    // then: only the first loop is running
    expect(fetchHarness.calls).toHaveLength(1);
    expect(JSON.parse(fetchHarness.calls[0]?.init?.body as string)).toEqual({
      cursor: 0,
    });
  });
});
