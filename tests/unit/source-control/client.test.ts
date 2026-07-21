import { describe, expect, it, vi } from "vitest";

import {
  createSourceControlClient,
  createSourceControlSessionId,
  type SourceControlConnectionStatus,
  type SourceControlTimer,
} from "../../../src/browser/source-control/client.js";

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

class ManualTimer implements SourceControlTimer {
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
    if (entry === undefined) throw new Error("No retry is pending.");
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

function createHarnessClient(
  fetchHarness: FetchHarness,
  timer: ManualTimer,
  overrides: Partial<Parameters<typeof createSourceControlClient>[0]> = {},
) {
  const commands = vi.fn();
  const acknowledgements = vi.fn();
  const errors = vi.fn();
  const statuses: SourceControlConnectionStatus[] = [];
  const requestTimer = new ManualTimer();
  const client = createSourceControlClient({
    sessionId: "session-a",
    sourceId: "simulator.petrinet",
    fetch: fetchHarness.fetch,
    timer,
    requestTimer,
    initialRetryMilliseconds: 10,
    maximumRetryMilliseconds: 20,
    onCommand: commands,
    onCompletionAcknowledged: acknowledgements,
    onError: errors,
    onStatusChange: (status) => statuses.push(status),
    ...overrides,
  });
  return { acknowledgements, client, commands, errors, requestTimer, statuses };
}

describe("browser source-control client", () => {
  it("stops after config reports that source control is disabled", async () => {
    // given: a client with a current simulator snapshot
    const fetchHarness = new FetchHarness();
    const timer = new ManualTimer();
    const { client, statuses } = createHarnessClient(fetchHarness, timer);
    client.publish({ revision: 0, source: "source", buildStatus: "ready" });

    // when: the config endpoint disables source control
    fetchHarness.respond(0, { enabled: false });
    await flushPromises();

    // then: no poll is opened and the disabled status is visible
    expect(fetchHarness.calls).toHaveLength(1);
    expect(fetchHarness.calls[0]?.input).toBe("/api/source-control/config");
    expect(fetchHarness.calls[0]?.init).toMatchObject({ method: "GET" });
    expect(statuses).toEqual(["checking", "disabled"]);
  });

  it("retries config discovery after a transient failure", async () => {
    // given: the first config request fails while a current snapshot is available
    const fetchHarness = new FetchHarness();
    const timer = new ManualTimer();
    const { client, errors, statuses } = createHarnessClient(fetchHarness, timer);
    client.publish({ revision: 0, source: "source", buildStatus: "ready" });
    fetchHarness.respond(0, { error: "unavailable" }, 503);
    await flushPromises();

    // when: the retry fires and config reports source control enabled
    expect(timer.delays).toEqual([10]);
    timer.runNext();
    fetchHarness.respond(1, { enabled: true });
    await flushPromises();

    // then: the page recovers without reload and opens its first long poll
    expect(errors).toHaveBeenCalledOnce();
    expect(statuses).toContain("retrying");
    expect(fetchHarness.calls[2]?.input).toBe("/api/source-control/poll");
    expect(JSON.parse(fetchHarness.calls[2]?.init?.body as string)).toMatchObject({
      sessionId: "session-a",
      revision: 0,
      source: "source",
    });
  });

  it("retries when config discovery exceeds its request deadline", async () => {
    // given: config discovery remains half-open
    const fetchHarness = new FetchHarness();
    const timer = new ManualTimer();
    const { errors, requestTimer } = createHarnessClient(fetchHarness, timer, {
      configRequestMilliseconds: 50,
    });

    // when: the config deadline aborts the request
    requestTimer.runNext();
    fetchHarness.reject(0, new DOMException("aborted", "AbortError"));
    await flushPromises();

    // then: the timeout is surfaced and bounded discovery retry is armed
    expect(errors).toHaveBeenCalledWith(expect.objectContaining({
      message: "Source-control config timed out.",
    }));
    expect(timer.delays).toEqual([10]);
    expect(timer.pending).toBe(1);
  });

  it("retries when a long poll exceeds its request deadline", async () => {
    // given: enabled source control with one half-open long poll
    const fetchHarness = new FetchHarness();
    const timer = new ManualTimer();
    const { client, errors, requestTimer } = createHarnessClient(
      fetchHarness,
      timer,
      { pollRequestMilliseconds: 50 },
    );
    client.publish({ revision: 0, source: "source", buildStatus: "ready" });
    fetchHarness.respond(0, { enabled: true });
    await flushPromises();

    // when: the poll deadline aborts the request
    requestTimer.runNext();
    fetchHarness.reject(1, new DOMException("aborted", "AbortError"));
    await flushPromises();

    // then: the timeout is surfaced and a bounded poll retry is armed
    expect(errors).toHaveBeenCalledWith(expect.objectContaining({
      message: "Source-control poll timed out.",
    }));
    expect(timer.delays).toEqual([10]);
    expect(timer.pending).toBe(1);
  });

  it("posts closed snapshot JSON and delivers an exact replacement command", async () => {
    // given: enabled source control and source containing significant whitespace
    const fetchHarness = new FetchHarness();
    const timer = new ManualTimer();
    const { client, commands } = createHarnessClient(fetchHarness, timer);
    const source = "net Current {\r\n\t// keep  \r\n}\r\n";
    const replacement = "net Replacement {\n  // 🦉 exact\t\n}\n";
    client.publish({ revision: 7, source, buildStatus: "invalid" });
    fetchHarness.respond(0, { enabled: true });
    await flushPromises();

    // when: the long poll returns a replace-source command
    const pollBody = JSON.parse(fetchHarness.calls[1]?.init?.body as string);
    fetchHarness.respond(1, {
      ok: true,
      command: {
        commandId: "command-7",
        kind: "replace-source",
        expectedRevision: 7,
        source: replacement,
      },
    });
    await flushPromises();

    // then: the request and command preserve exact source text with no extra fields
    expect(pollBody).toEqual({
      sessionId: "session-a",
      sourceId: "simulator.petrinet",
      revision: 7,
      source,
      buildStatus: "invalid",
    });
    expect(commands).toHaveBeenCalledWith({
      commandId: "command-7",
      kind: "replace-source",
      expectedRevision: 7,
      source: replacement,
    });
    expect(fetchHarness.calls).toHaveLength(2);
  });

  it("acknowledges refresh commands without changing or formatting source", async () => {
    // given: an enabled page with an exact current source snapshot
    const fetchHarness = new FetchHarness();
    const timer = new ManualTimer();
    const { acknowledgements, client, commands } = createHarnessClient(
      fetchHarness,
      timer,
    );
    const source = "net Refresh {\r\n\t// keep exact  \r\n}\r\n";
    client.publish({ revision: 4, source, buildStatus: "ready" });
    fetchHarness.respond(0, { enabled: true });
    await flushPromises();

    // when: the server asks the page to refresh its mirrored source
    fetchHarness.respond(1, {
      ok: true,
      command: { commandId: "refresh-4", kind: "refresh-source" },
    });
    await flushPromises();

    // then: the next poll reports unchanged with the original exact source
    expect(fetchHarness.calls).toHaveLength(3);
    expect(JSON.parse(fetchHarness.calls[2]?.init?.body as string)).toEqual({
      sessionId: "session-a",
      sourceId: "simulator.petrinet",
      revision: 4,
      source,
      buildStatus: "ready",
      completion: { commandId: "refresh-4", status: "unchanged" },
    });
    expect(commands).not.toHaveBeenCalled();

    // when: the server accepts the refresh completion
    fetchHarness.respond(2, { ok: true, command: null });
    await flushPromises();

    // then: polling continues without asking reducer state to acknowledge it
    expect(fetchHarness.calls).toHaveLength(4);
    expect(acknowledgements).not.toHaveBeenCalled();
    expect(JSON.parse(fetchHarness.calls[3]?.init?.body as string)).toEqual({
      sessionId: "session-a",
      sourceId: "simulator.petrinet",
      revision: 4,
      source,
      buildStatus: "ready",
    });
  });

  it("aborts the active poll and republishes whenever simulator state changes", async () => {
    // given: one active long poll for revision zero
    const fetchHarness = new FetchHarness();
    const timer = new ManualTimer();
    const { client } = createHarnessClient(fetchHarness, timer);
    client.publish({ revision: 0, source: "first", buildStatus: "compiling" });
    fetchHarness.respond(0, { enabled: true });
    await flushPromises();
    const firstSignal = fetchHarness.calls[1]?.init?.signal as AbortSignal;

    // when: a newer simulator state is published before that poll completes
    client.publish({ revision: 1, source: "second", buildStatus: "idle" });

    // then: the old request is aborted and exactly one replacement poll is active
    expect(firstSignal.aborted).toBe(true);
    expect(fetchHarness.calls).toHaveLength(3);
    expect(JSON.parse(fetchHarness.calls[2]?.init?.body as string)).toEqual({
      sessionId: "session-a",
      sourceId: "simulator.petrinet",
      revision: 1,
      source: "second",
      buildStatus: "idle",
    });
    expect((fetchHarness.calls[2]?.init?.signal as AbortSignal).aborted).toBe(false);
  });

  it("republishes same-revision build status changes immediately", async () => {
    // given: one active long poll for a compiling revision
    const fetchHarness = new FetchHarness();
    const timer = new ManualTimer();
    const { client } = createHarnessClient(fetchHarness, timer);
    client.publish({ revision: 2, source: "source", buildStatus: "compiling" });
    fetchHarness.respond(0, { enabled: true });
    await flushPromises();
    const firstSignal = fetchHarness.calls[1]?.init?.signal as AbortSignal;

    // when: browser compilation completes without changing source revision
    client.publish({ revision: 2, source: "source", buildStatus: "ready" });

    // then: the stale compiling poll is replaced by the ready observation
    expect(firstSignal.aborted).toBe(true);
    expect(JSON.parse(fetchHarness.calls[2]?.init?.body as string)).toMatchObject({
      revision: 2,
      source: "source",
      buildStatus: "ready",
    });
  });

  it("acknowledges a reported completion before polling the cleared state", async () => {
    // given: a pending applied completion in the next poll request
    const fetchHarness = new FetchHarness();
    const timer = new ManualTimer();
    const { acknowledgements, client } = createHarnessClient(fetchHarness, timer);
    client.publish({
      revision: 1,
      source: "replacement",
      buildStatus: "compiling",
      completion: { commandId: "command-1", status: "applied" },
    });
    fetchHarness.respond(0, { enabled: true });
    await flushPromises();

    // when: the server accepts that poll without returning another command
    fetchHarness.respond(1, { ok: true, command: null });
    await flushPromises();

    // then: the completion is acknowledged and no stale-completion poll starts
    expect(acknowledgements).toHaveBeenCalledWith("command-1");
    expect(fetchHarness.calls).toHaveLength(2);
    expect(JSON.parse(fetchHarness.calls[1]?.init?.body as string).completion).toEqual({
      commandId: "command-1",
      status: "applied",
    });

    // when: committed reducer state republishes without the acknowledged completion
    client.publish({ revision: 1, source: "replacement", buildStatus: "compiling" });

    // then: the following poll omits completion entirely
    expect(fetchHarness.calls).toHaveLength(3);
    expect(JSON.parse(fetchHarness.calls[2]?.init?.body as string)).toEqual({
      sessionId: "session-a",
      sourceId: "simulator.petrinet",
      revision: 1,
      source: "replacement",
      buildStatus: "compiling",
    });
  });

  it("retries poll errors with exponential delay capped at the configured bound", async () => {
    // given: enabled source control with ten-to-twenty millisecond retry bounds
    const fetchHarness = new FetchHarness();
    const timer = new ManualTimer();
    const { client, errors, statuses } = createHarnessClient(fetchHarness, timer);
    client.publish({ revision: 0, source: "source", buildStatus: "ready" });
    fetchHarness.respond(0, { enabled: true });
    await flushPromises();

    // when: three consecutive poll attempts fail
    fetchHarness.reject(1, new Error("offline one"));
    await flushPromises();
    timer.runNext();
    fetchHarness.reject(2, new Error("offline two"));
    await flushPromises();
    timer.runNext();
    fetchHarness.reject(3, new Error("offline three"));
    await flushPromises();

    // then: retries remain bounded and errors are surfaced without parallel polls
    expect(timer.delays).toEqual([10, 20, 20]);
    expect(timer.pending).toBe(1);
    expect(errors).toHaveBeenCalledTimes(3);
    expect(statuses.at(-1)).toBe("retrying");
  });

  it("treats non-closed protocol responses as retryable adapter errors", async () => {
    // given: an enabled client with an active poll
    const fetchHarness = new FetchHarness();
    const timer = new ManualTimer();
    const { client, commands, errors } = createHarnessClient(fetchHarness, timer);
    client.publish({ revision: 0, source: "source", buildStatus: "ready" });
    fetchHarness.respond(0, { enabled: true });
    await flushPromises();

    // when: the response contains an undeclared field
    fetchHarness.respond(1, { ok: true, command: null, extra: true });
    await flushPromises();

    // then: no command is dispatched and the bounded retry path is armed
    expect(commands).not.toHaveBeenCalled();
    expect(errors).toHaveBeenCalledWith(expect.any(TypeError));
    expect(timer.delays).toEqual([10]);
    expect(timer.pending).toBe(1);
  });

  it("blocks permanent publication failures until source materially changes", async () => {
    // given: an enabled client publishing one snapshot
    const fetchHarness = new FetchHarness();
    const timer = new ManualTimer();
    const { client, errors, statuses } = createHarnessClient(fetchHarness, timer);
    client.publish({ revision: 0, source: "oversized", buildStatus: "idle" });
    fetchHarness.respond(0, { enabled: true });
    await flushPromises();

    // when: the server permanently rejects that exact publication
    fetchHarness.respond(1, { error: "source-limit" }, 413);
    await flushPromises();
    client.publish({ revision: 0, source: "oversized", buildStatus: "invalid" });

    // then: the invalid snapshot is not retried forever as build status changes
    expect(errors).toHaveBeenCalledOnce();
    expect(statuses.at(-1)).toBe("error");
    expect(timer.pending).toBe(0);
    expect(fetchHarness.calls).toHaveLength(2);

    // when: a materially different source revision is published
    client.publish({ revision: 1, source: "within limit", buildStatus: "idle" });

    // then: publication resumes immediately for the new exact source
    expect(fetchHarness.calls).toHaveLength(3);
    expect(JSON.parse(fetchHarness.calls[2]?.init?.body as string)).toMatchObject({
      revision: 1,
      source: "within limit",
    });
  });

  it("aborts in-flight work and suppresses callbacks after unmount disposal", async () => {
    // given: an enabled client with one active long poll
    const fetchHarness = new FetchHarness();
    const timer = new ManualTimer();
    const { acknowledgements, client, commands, errors } = createHarnessClient(
      fetchHarness,
      timer,
    );
    client.publish({ revision: 0, source: "source", buildStatus: "ready" });
    fetchHarness.respond(0, { enabled: true });
    await flushPromises();
    const signal = fetchHarness.calls[1]?.init?.signal as AbortSignal;

    // when: the owner disposes the client before the poll responds
    client.dispose();
    fetchHarness.respond(1, {
      ok: true,
      command: {
        commandId: "late-command",
        kind: "replace-source",
        expectedRevision: 0,
        source: "late",
      },
    });
    await flushPromises();

    // then: the poll is aborted and no late command, acknowledgement, error, or retry escapes
    expect(signal.aborted).toBe(true);
    expect(commands).not.toHaveBeenCalled();
    expect(acknowledgements).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
    expect(timer.pending).toBe(0);
    expect(fetchHarness.calls[2]?.input).toBe("/api/source-control/disconnect");
    expect(fetchHarness.calls[2]?.init).toMatchObject({
      method: "POST",
      keepalive: true,
    });
    expect(JSON.parse(fetchHarness.calls[2]?.init?.body as string)).toEqual({
      sessionId: "session-a",
    });
  });

  it("generates a cryptographically random page session identifier", () => {
    // given: a crypto provider with native random UUID support
    const randomUUID = vi.fn(() => "93d51b40-139e-489a-83ac-940f4e56ddaf");
    const cryptoObject = {
      randomUUID,
      getRandomValues: vi.fn(),
    } as unknown as Crypto;

    // when: a source-control session identifier is allocated
    const sessionId = createSourceControlSessionId(cryptoObject);

    // then: the browser crypto primitive supplies the identifier directly
    expect(sessionId).toBe("93d51b40-139e-489a-83ac-940f4e56ddaf");
    expect(randomUUID).toHaveBeenCalledOnce();
  });
});
