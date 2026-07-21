import { describe, expect, it, vi } from "vitest";

import {
  LiveSourceHub,
  LiveSourceHubError,
  sourceSha256,
  type SourceControlPollRequest,
} from "../../src/server/live-source-hub.js";

function snapshot(
  revision = 0,
  source = "net live {}",
  completion?: SourceControlPollRequest["completion"],
): SourceControlPollRequest {
  return {
    sessionId: "page-session",
    sourceId: "simulator.petrinet",
    revision,
    source,
    buildStatus: "ready",
    ...(completion === undefined ? {} : { completion }),
  };
}

async function expectHubError(
  promise: Promise<unknown>,
  kind: LiveSourceHubError["kind"],
): Promise<void> {
  await expect(promise).rejects.toMatchObject({ kind });
}

describe("LiveSourceHub", () => {
  it("forces a browser round trip before returning a read", async () => {
    // given: a browser has one outstanding poll with its current snapshot
    const hub = new LiveSourceHub({ pollMilliseconds: 1_000 });
    const firstPollController = new AbortController();
    const firstPoll = hub.poll(snapshot(), firstPollController.signal);

    // when: a reader asks for the live source
    const read = hub.readFresh("page-session");
    const commandResponse = await firstPoll;
    const command = commandResponse.command;
    if (command === null) throw new TypeError("Expected a refresh command.");
    const nextPollController = new AbortController();
    const nextPoll = hub.poll(
      snapshot(0, "net live {}", {
        commandId: command.commandId,
        status: "unchanged",
      }),
      nextPollController.signal,
    );
    const result = await read;

    // then: the read resolves only from the republished browser snapshot
    expect(command).toEqual({
      commandId: expect.any(String),
      kind: "refresh-source",
    });
    expect(result).toEqual({
      sourceId: "simulator.petrinet",
      source: "net live {}",
      utf8Bytes: Buffer.byteLength("net live {}", "utf8"),
      buildStatus: "ready",
      version: {
        sessionId: "page-session",
        revision: 0,
        sha256: sourceSha256("net live {}"),
      },
    });

    // and: aborting the next long poll removes it cleanly
    nextPollController.abort();
    await expectHubError(nextPoll, "superseded");
    hub.close();
  });

  it("completes replacement only after acknowledgement and republication", async () => {
    // given: a browser-published source and exact version
    const hub = new LiveSourceHub({ pollMilliseconds: 1_000 });
    const pollController = new AbortController();
    const browserPoll = hub.poll(snapshot(), pollController.signal);
    const expectedVersion = {
      sessionId: "page-session",
      revision: 0,
      sha256: sourceSha256("net live {}"),
    };

    // when: a complete replacement is requested and the browser applies it
    const replacement = hub.replaceSource(
      "page-session",
      expectedVersion,
      "temporarily invalid source",
    );
    const command = (await browserPoll).command;
    if (command === null || command.kind !== "replace-source") {
      throw new TypeError("Expected a replace command.");
    }
    const nextPollController = new AbortController();
    const nextPoll = hub.poll(
      snapshot(1, "temporarily invalid source", {
        commandId: command.commandId,
        status: "applied",
      }),
      nextPollController.signal,
    );
    const result = await replacement;

    // then: invalid DSL is accepted as exact source with the browser revision
    expect(command).toEqual({
      commandId: expect.any(String),
      kind: "replace-source",
      expectedRevision: 0,
      source: "temporarily invalid source",
    });
    expect(result.version).toEqual({
      sessionId: "page-session",
      revision: 1,
      sha256: sourceSha256("temporarily invalid source"),
    });
    expect(result.source).toBe("temporarily invalid source");

    // and: a stale complete version fails without queuing another command
    await expectHubError(
      hub.replaceSource("page-session", expectedVersion, "another source"),
      "conflict",
    );
    nextPollController.abort();
    await expectHubError(nextPoll, "superseded");
    hub.close();
  });

  it("ignores a late browser completion after a delivered command times out", async () => {
    // given: a replacement command has been delivered to the browser
    vi.useFakeTimers();
    const hub = new LiveSourceHub({
      commandMilliseconds: 100,
      pollMilliseconds: 1_000,
    });
    try {
      const browserPoll = hub.poll(snapshot(), new AbortController().signal);
      const replacement = hub.replaceSource(
        "page-session",
        {
          sessionId: "page-session",
          revision: 0,
          sha256: sourceSha256("net live {}"),
        },
        "late applied source",
      );
      const command = (await browserPoll).command;
      if (command === null || command.kind !== "replace-source") {
        throw new TypeError("Expected a replace command.");
      }
      const timedOut = expectHubError(replacement, "command-timeout");

      // when: the MCP wait times out before the browser republishes its completion
      await vi.advanceTimersByTimeAsync(100);
      await timedOut;
      const nextController = new AbortController();
      const nextPoll = hub.poll(
        snapshot(1, "late applied source", {
          commandId: command.commandId,
          status: "applied",
        }),
        nextController.signal,
      );

      // then: the late completion is a tombstoned duplicate, not a permanent protocol error
      nextController.abort();
      await expectHubError(nextPoll, "superseded");
    } finally {
      hub.close();
      vi.useRealTimers();
    }
  });

  it("accepts an orphaned completion after a server restart", async () => {
    // given: a new hub receives a browser snapshot carrying an old command completion
    const hub = new LiveSourceHub({ pollMilliseconds: 1_000 });
    const controller = new AbortController();

    // when: the page republishes its current source and the orphaned completion
    const poll = hub.poll(
      snapshot(3, "source after restart", {
        commandId: "command-from-previous-process",
        status: "applied",
      }),
      controller.signal,
    );

    // then: the completion is accepted idempotently and the page can keep polling
    controller.abort();
    await expectHubError(poll, "superseded");
    hub.close();
  });

  it("rejects a second outstanding poll for one page session", async () => {
    // given: one outstanding browser poll
    const hub = new LiveSourceHub({ pollMilliseconds: 1_000 });
    const firstController = new AbortController();
    const first = hub.poll(snapshot(), firstController.signal);

    // when: a delayed same-revision poll carries an older build observation
    const second = hub.poll(
      { ...snapshot(), buildStatus: "compiling" },
      new AbortController().signal,
    );

    // then: it is rejected before mutating the ready mirrored snapshot
    await expectHubError(second, "poll-active");
    expect(hub.listSessions()[0]?.buildStatus).toBe("ready");
    firstController.abort();
    await expectHubError(first, "superseded");
    hub.close();
  });

  it("bounds queued commands and command acknowledgement time", async () => {
    // given: a one-command queue and a published page with no outstanding poll
    const hub = new LiveSourceHub({
      commandsPerSession: 1,
      commandMilliseconds: 10,
      pollMilliseconds: 1,
    });
    await expect(
      hub.poll(snapshot(), new AbortController().signal),
    ).resolves.toEqual({ ok: true, command: null });

    // when: one read waits and a second read is requested
    const first = hub.readFresh("page-session");
    const second = hub.readFresh("page-session");

    // then: the queue bound rejects the second and the first times out
    await expectHubError(second, "queue-full");
    await expectHubError(first, "command-timeout");
    hub.close();
  });

  it("cleans pending polls and commands when closed", async () => {
    // given: one hub with a pending poll
    const pollingHub = new LiveSourceHub({ pollMilliseconds: 1_000 });
    const poll = pollingHub.poll(snapshot(), new AbortController().signal);

    // when: the ephemeral hub closes
    pollingHub.close();

    // then: the poll wait is rejected
    await expectHubError(poll, "closed");

    // given: another published hub with a queued command
    const commandHub = new LiveSourceHub({ pollMilliseconds: 1 });
    await commandHub.poll(snapshot(), new AbortController().signal);
    const read = commandHub.readFresh("page-session");

    // when: that hub closes
    commandHub.close();

    // then: the command wait is rejected too
    await expectHubError(read, "closed");
  });
});
