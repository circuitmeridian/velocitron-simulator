import { describe, expect, it, vi } from "vitest";

import {
  LAYOUT_LIMITS,
  LayoutCancelledError,
  LayoutOperationError,
  LayoutScheduler,
  LayoutService,
  type GraphvizExecutor,
} from "../../src/server/layout.js";

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolvePromise: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
  });
  return {
    promise,
    resolve: () => resolvePromise?.(),
  };
}

const EMPTY_REQUEST = {
  requestId: "queue-test",
  revision: 1,
  direction: "TB",
  net: {
    name: "empty",
    places: [],
    transitions: [],
    arcs: [],
  },
} as const;

describe("layout scheduler", () => {
  it("admits exactly two active children and eight queued requests", async () => {
    const scheduler = new LayoutScheduler();
    const firstGate = deferred();
    const secondGate = deferred();
    let active = 0;
    let maximumActive = 0;
    const tasks = Array.from(
      { length: LAYOUT_LIMITS.concurrentProcesses + LAYOUT_LIMITS.queuedRequests },
      (_, index) =>
        scheduler.schedule(async () => {
          active += 1;
          maximumActive = Math.max(maximumActive, active);
          if (index === 0) {
            await firstGate.promise;
          } else if (index === 1) {
            await secondGate.promise;
          }
          active -= 1;
          return index;
        }, new AbortController().signal),
    );

    expect(active).toBe(LAYOUT_LIMITS.concurrentProcesses);
    await expect(
      scheduler.schedule(async () => 99, new AbortController().signal),
    ).rejects.toEqual(
      expect.objectContaining<Partial<LayoutOperationError>>({ kind: "layout-busy" }),
    );

    firstGate.resolve();
    secondGate.resolve();
    await expect(Promise.all(tasks)).resolves.toEqual(
      Array.from({ length: 10 }, (_, index) => index),
    );
    expect(maximumActive).toBe(LAYOUT_LIMITS.concurrentProcesses);
    expect(active).toBe(0);
  });

  it("removes an aborted queued request without starting it", async () => {
    const scheduler = new LayoutScheduler(1, 1);
    const activeGate = deferred();
    const active = scheduler.schedule(async () => activeGate.promise, new AbortController().signal);
    const queuedController = new AbortController();
    let queuedStarted = false;
    const queued = scheduler.schedule(async () => {
      queuedStarted = true;
    }, queuedController.signal);

    queuedController.abort();
    await expect(queued).rejects.toBeInstanceOf(LayoutCancelledError);
    expect(queuedStarted).toBe(false);
    activeGate.resolve();
    await active;
  });

  it("applies the whole-request deadline while work is queued", async () => {
    vi.useFakeTimers();
    try {
      const execute: GraphvizExecutor = async (_dot, { signal }) =>
        await new Promise<string>((_resolve, reject) => {
          const onAbort = (): void => reject(signal?.reason);
          signal?.addEventListener("abort", onAbort, { once: true });
          if (signal?.aborted === true) {
            onAbort();
          }
        });
      const service = new LayoutService({
        execute,
        scheduler: new LayoutScheduler(1, 8),
      });
      const active = service.layout(EMPTY_REQUEST);
      const queued = service.layout({ ...EMPTY_REQUEST, requestId: "queued" });

      const activeResult = active.catch((error: unknown) => error);
      const queuedResult = queued.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(LAYOUT_LIMITS.requestMilliseconds);
      await expect(activeResult).resolves.toEqual(
        expect.objectContaining<Partial<LayoutOperationError>>({
          kind: "layout-timeout",
        }),
      );
      await expect(queuedResult).resolves.toEqual(
        expect.objectContaining<Partial<LayoutOperationError>>({
          kind: "layout-timeout",
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
