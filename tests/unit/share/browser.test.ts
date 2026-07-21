import { describe, expect, it } from "vitest";

import {
  createShareLinkManager,
  createShareUrl,
  decodeShareFragment,
  encodeShareFragment,
  loadInitialSharedSource,
  type ShareClipboard,
  type ShareHistory,
  type ShareTimer,
} from "../../../src/browser/share";

class ManualTimer implements ShareTimer {
  private nextHandle = 1;
  private readonly callbacks = new Map<number, () => void>();

  setTimeout(callback: () => void): number {
    const handle = this.nextHandle;
    this.nextHandle += 1;
    this.callbacks.set(handle, callback);
    return handle;
  }

  clearTimeout(handle: unknown): void {
    this.callbacks.delete(handle as number);
  }

  runAll(): void {
    const pending = [...this.callbacks.values()];
    this.callbacks.clear();
    for (const callback of pending) {
      callback();
    }
  }
}

class RacyTimer implements ShareTimer {
  readonly callbacks: Array<() => void> = [];

  setTimeout(callback: () => void): number {
    this.callbacks.push(callback);
    return this.callbacks.length;
  }

  clearTimeout(): void {
    // A callback already queued by a browser can still win the cancellation race.
  }
}

class FakeBrowser implements ShareHistory {
  href: string;
  readonly replacements: Array<string | URL | null | undefined> = [];
  state: unknown = { preserved: true };

  constructor(href: string) {
    this.href = href;
  }

  replaceState(
    data: unknown,
    _unused: string,
    url?: string | URL | null,
  ): void {
    this.state = data;
    this.replacements.push(url);
    if (url !== undefined && url !== null) {
      this.href = new URL(url, this.href).href;
    }
  }
}

class DeferredClipboard implements ShareClipboard {
  readonly writes: string[] = [];
  private readonly completions: Array<() => void> = [];

  writeText(value: string): Promise<void> {
    this.writes.push(value);
    const { promise, resolve } = (
      Promise as PromiseConstructor & {
        withResolvers(): { promise: Promise<void>; resolve: () => void };
      }
    ).withResolvers();
    this.completions.push(resolve);
    return promise;
  }

  finishNext(): void {
    const finish = this.completions.shift();
    if (finish === undefined) {
      throw new Error("No clipboard operation is pending.");
    }
    finish();
  }
}

function resolvedClipboard(writes: string[]): ShareClipboard {
  return {
    writeText(value: string): Promise<void> {
      writes.push(value);
      return Promise.resolve();
    },
  };
}

describe("browser share helpers", () => {
  it("loads only an exact petrinet share from the initial location hash", () => {
    const source = "net Initial {\n}\n";

    expect(
      loadInitialSharedSource({ hash: encodeShareFragment(source) }),
    ).toBe(source);
    expect(loadInitialSharedSource({ hash: "" })).toBeUndefined();
    expect(loadInitialSharedSource({ hash: "#section" })).toBeUndefined();
  });

  it("debounces history replacement and rejects an older revision", () => {
    const timer = new ManualTimer();
    const browser = new FakeBrowser("https://example.test/sim?keep=yes#old");
    const manager = createShareLinkManager({
      clipboard: resolvedClipboard([]),
      debounceMilliseconds: 250,
      history: browser,
      location: browser,
      timer,
    });

    expect(manager.schedule({ revision: 4, source: "old" })).toBe(true);
    expect(manager.schedule({ revision: 5, source: "new" })).toBe(true);
    expect(manager.schedule({ revision: 3, source: "stale" })).toBe(false);
    expect(browser.replacements).toEqual([]);

    timer.runAll();

    expect(browser.replacements).toEqual([encodeShareFragment("new")]);
    expect(decodeShareFragment(new URL(browser.href).hash)).toBe("new");
  });

  it("keeps a cancelled older timer from replacing a newer source", () => {
    const timer = new RacyTimer();
    const browser = new FakeBrowser("https://example.test/sim");
    const manager = createShareLinkManager({
      clipboard: resolvedClipboard([]),
      debounceMilliseconds: 10,
      history: browser,
      location: browser,
      timer,
    });

    manager.schedule({ revision: 1, source: "first" });
    manager.schedule({ revision: 2, source: "second" });
    timer.callbacks[0]?.();
    timer.callbacks[1]?.();

    expect(browser.replacements).toEqual([encodeShareFragment("second")]);
  });

  it("lets cancel stop the current timer after a stale callback runs", () => {
    const timer = new RacyTimer();
    const browser = new FakeBrowser("https://example.test/sim");
    const manager = createShareLinkManager({
      clipboard: resolvedClipboard([]),
      debounceMilliseconds: 10,
      history: browser,
      location: browser,
      timer,
    });

    manager.schedule({ revision: 1, source: "first" });
    manager.schedule({ revision: 2, source: "second" });
    timer.callbacks[0]?.();
    manager.cancel();
    timer.callbacks[1]?.();

    expect(browser.replacements).toEqual([]);
  });

  it("creates and copies a full reloadable URL without putting source in query", async () => {
    const source = "net Shared {\r\n  // 🦉\r\n}\r\n";
    const timer = new ManualTimer();
    const browser = new FakeBrowser(
      "https://example.test/simulator/index.html?keep=a%20b&x=1#old",
    );
    const writes: string[] = [];
    const manager = createShareLinkManager({
      clipboard: resolvedClipboard(writes),
      debounceMilliseconds: 100,
      history: browser,
      location: browser,
      timer,
    });
    manager.schedule({ revision: 8, source });

    const copied = await manager.copy();

    expect(copied).toBe(writes[0]);
    const reloaded = new URL(copied as string);
    expect(reloaded.search).toBe("?keep=a%20b&x=1");
    expect(loadInitialSharedSource(reloaded)).toBe(source);
    expect(browser.replacements).toEqual([encodeShareFragment(source)]);
    expect(new URL(browser.href).search).toBe("?keep=a%20b&x=1");
  });

  it("builds an explicit link by replacing only the fragment", () => {
    const link = createShareUrl("exact\nsource", {
      href: "https://example.test/a/b?untouched=true#previous",
    });
    const url = new URL(link);

    expect(url.pathname).toBe("/a/b");
    expect(url.search).toBe("?untouched=true");
    expect(decodeShareFragment(url.hash)).toBe("exact\nsource");
  });

  it("cancels a queued stale copy before it reaches clipboard or history", async () => {
    const timer = new ManualTimer();
    const browser = new FakeBrowser("https://example.test/sim");
    const clipboard = new DeferredClipboard();
    const manager = createShareLinkManager({
      clipboard,
      debounceMilliseconds: 10,
      history: browser,
      location: browser,
      timer,
    });

    manager.schedule({ revision: 1, source: "first" });
    const oldCopy = manager.copy();
    manager.schedule({ revision: 2, source: "second" });

    await expect(oldCopy).resolves.toBeUndefined();
    expect(clipboard.writes).toEqual([]);
    expect(browser.replacements).toEqual([]);
  });

  it("serializes overlapping copies so the newest source is written last", async () => {
    const timer = new ManualTimer();
    const browser = new FakeBrowser("https://example.test/sim?q=kept");
    const clipboard = new DeferredClipboard();
    const manager = createShareLinkManager({
      clipboard,
      debounceMilliseconds: 10,
      history: browser,
      location: browser,
      timer,
    });

    manager.schedule({ revision: 1, source: "first" });
    const firstCopy = manager.copy();
    await Promise.resolve();
    expect(clipboard.writes).toHaveLength(1);

    manager.schedule({ revision: 2, source: "second" });
    const secondCopy = manager.copy();
    clipboard.finishNext();
    await expect(firstCopy).resolves.toBeUndefined();
    await Promise.resolve();
    expect(clipboard.writes).toHaveLength(2);

    clipboard.finishNext();
    const newestLink = await secondCopy;
    expect(newestLink).toBe(clipboard.writes[1]);
    expect(loadInitialSharedSource(new URL(newestLink as string))).toBe("second");
    expect(new URL(newestLink as string).search).toBe("?q=kept");
  });

  it("cancels pending timer and copy effects explicitly", async () => {
    const timer = new RacyTimer();
    const browser = new FakeBrowser("https://example.test/sim");
    const clipboard = new DeferredClipboard();
    const manager = createShareLinkManager({
      clipboard,
      debounceMilliseconds: 10,
      history: browser,
      location: browser,
      timer,
    });

    manager.schedule({ revision: 1, source: "source" });
    const copy = manager.copy();
    manager.cancel();
    timer.callbacks[0]?.();

    await expect(copy).resolves.toBeUndefined();
    expect(browser.replacements).toEqual([]);
    expect(clipboard.writes).toEqual([]);
  });
});
