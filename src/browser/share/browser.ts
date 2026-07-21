import { decodeShareFragment, encodeShareFragment } from "./codec";

export interface ShareHashLocation {
  readonly hash: string;
}

export interface ShareUrlLocation {
  readonly href: string;
}

export interface ShareHistory {
  readonly state: unknown;
  replaceState(data: unknown, unused: string, url?: string | URL | null): void;
}

export interface ShareClipboard {
  writeText(value: string): Promise<void>;
}

export interface ShareTimer {
  setTimeout(callback: () => void, delay: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface RevisionedShareSource {
  readonly revision: number;
  readonly source: string;
}

export interface ShareLinkManagerOptions {
  readonly clipboard: ShareClipboard;
  readonly debounceMilliseconds: number;
  readonly history: ShareHistory;
  readonly location: ShareUrlLocation;
  readonly onError?: (error: unknown, revision: number) => void;
  readonly timer: ShareTimer;
}

export interface ShareLinkManager {
  /**
   * Installs the newest source and schedules its fragment. Stale revisions are
   * ignored and return false.
   */
  schedule(value: RevisionedShareSource): boolean;
  /** Copies a full URL for the newest installed source. */
  copy(): Promise<string | undefined>;
  /** Cancels pending timer/copy effects without discarding the installed source. */
  cancel(): void;
}

function assertRevision(revision: number): void {
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw new RangeError("A source revision must be a non-negative safe integer.");
  }
}


export function loadInitialSharedSource(
  location: ShareHashLocation,
): string | undefined {
  if (!location.hash.startsWith("#petrinet=")) {
    return undefined;
  }
  return decodeShareFragment(location.hash);
}

export function createShareUrl(
  source: string,
  location: ShareUrlLocation,
): string {
  const url = new URL(location.href);
  url.hash = encodeShareFragment(source);
  return url.href;
}

export function createShareLinkManager(
  options: ShareLinkManagerOptions,
): ShareLinkManager {
  if (
    !Number.isFinite(options.debounceMilliseconds) ||
    options.debounceMilliseconds < 0
  ) {
    throw new RangeError("The share debounce must be a finite non-negative value.");
  }

  let latest: RevisionedShareSource | undefined;
  let generation = 0;
  let timerHandle: unknown;
  let copyRequest = 0;
  let copyTail: Promise<void> = Promise.resolve();

  const clearTimer = (): void => {
    if (timerHandle !== undefined) {
      options.timer.clearTimeout(timerHandle);
      timerHandle = undefined;
    }
  };

  const isCurrent = (
    snapshot: RevisionedShareSource,
    expectedGeneration: number,
  ): boolean =>
    generation === expectedGeneration &&
    latest?.revision === snapshot.revision &&
    latest.source === snapshot.source;


  const cancel = (): void => {
    clearTimer();
    generation += 1;
    copyRequest += 1;
  };

  const schedule = (value: RevisionedShareSource): boolean => {
    assertRevision(value.revision);
    if (latest !== undefined && value.revision < latest.revision) {
      return false;
    }
    if (
      latest !== undefined &&
      value.revision === latest.revision &&
      value.source !== latest.source
    ) {
      throw new RangeError("One source revision cannot identify two sources.");
    }

    clearTimer();
    latest = value;
    generation += 1;
    copyRequest += 1;
    const expectedGeneration = generation;
    timerHandle = options.timer.setTimeout(() => {
      if (!isCurrent(value, expectedGeneration)) {
        return;
      }
      timerHandle = undefined;
      try {
        options.history.replaceState(
          options.history.state,
          "",
          encodeShareFragment(value.source),
        );
      } catch (error) {
        if (isCurrent(value, expectedGeneration)) {
          options.onError?.(error, value.revision);
        }
      }
    }, options.debounceMilliseconds);
    return true;
  };

  const copy = (): Promise<string | undefined> => {
    if (latest === undefined) {
      return Promise.resolve(undefined);
    }

    clearTimer();
    const snapshot = latest;
    const expectedGeneration = generation;
    const request = ++copyRequest;
    const operation = copyTail.then(async () => {
      if (
        request !== copyRequest ||
        !isCurrent(snapshot, expectedGeneration)
      ) {
        return undefined;
      }

      const fragment = encodeShareFragment(snapshot.source);
      const url = new URL(options.location.href);
      url.hash = fragment;
      const link = url.href;
      if (
        request !== copyRequest ||
        !isCurrent(snapshot, expectedGeneration)
      ) {
        return undefined;
      }

      options.history.replaceState(options.history.state, "", fragment);
      await options.clipboard.writeText(link);
      if (
        request !== copyRequest ||
        !isCurrent(snapshot, expectedGeneration)
      ) {
        return undefined;
      }
      return link;
    });

    copyTail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  };

  return { cancel, copy, schedule };
}

