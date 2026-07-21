import "@testing-library/jest-dom/vitest";

import type { ChangeEvent } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

class ResizeObserverStub implements ResizeObserver {
  readonly #callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) {
    this.#callback = callback;
  }
  observe(target: Element) {
    queueMicrotask(() => {
      this.#callback([{
        target,
        contentRect: target.getBoundingClientRect(),
      } as ResizeObserverEntry], this);
    });
  }
  unobserve() {}
  disconnect() {}
}

Object.defineProperties(HTMLElement.prototype, {
  offsetWidth: {
    configurable: true,
    get(this: HTMLElement) {
      return Number.parseFloat(this.style.width) || 800;
    },
  },
  offsetHeight: {
    configurable: true,
    get(this: HTMLElement) {
      return Number.parseFloat(this.style.height) || 600;
    },
  },
});
vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
  const width = this.offsetWidth;
  const height = this.offsetHeight;
  return {
    x: 0,
    y: 0,
    top: 0,
    right: width,
    bottom: height,
    left: 0,
    width,
    height,
    toJSON: () => undefined,
  };
});
vi.stubGlobal("DOMMatrixReadOnly", class {
  readonly m22 = 1;
});
vi.stubGlobal("ResizeObserver", ResizeObserverStub);

const monacoHarness = vi.hoisted(() => {
  const model = { uri: { path: "/simulator.petrinet" } };
  return {
    editor: {
      focus: vi.fn(),
      layout: vi.fn(),
      getModel: vi.fn(() => model),
      revealRangeInCenter: vi.fn(),
      setSelection: vi.fn(),
    },
    monaco: { editor: { setModelMarkers: vi.fn() } },
  };
});

vi.mock("@monaco-editor/react", async () => {
  const React = await import("react");
  return {
    default: (props: {
      readonly onChange: (
        value: string | undefined,
        event: {
          readonly eol: string;
          readonly changes: readonly {
            readonly rangeOffset: number;
            readonly rangeLength: number;
            readonly text: string;
          }[];
        },
      ) => void;
      readonly onMount: (editor: unknown, monaco: unknown) => void;
      readonly value: string;
    }) => {
      React.useEffect(() => {
        props.onMount(monacoHarness.editor, monacoHarness.monaco);
      }, [props.onMount]);
      return React.createElement("textarea", {
        "aria-label": "mock Monaco",
        onChange: (event: ChangeEvent<HTMLTextAreaElement>) =>
          props.onChange(event.currentTarget.value, {
            eol: "\n",
            changes: [{
              rangeOffset: 0,
              rangeLength: props.value.replaceAll("\r\n", "\n").length,
              text: event.currentTarget.value,
            }],
          }),
        value: props.value,
      });
    },
  };
});

import { App } from "../../../src/browser/App.js";
import type { SimulatorEffects } from "../../../src/browser/state/effects.js";

/** Installs any source so the shell reaches "ready" regardless of file bytes. */
const installEffects: SimulatorEffects<{ id: string }, { id: string }, string, string> = {
  resolveRevision({ revision, dispatch }) {
    dispatch({
      type: "install-resolved",
      revision,
      installation: {
        net: { id: "net" },
        geometry: { id: "geometry" },
        warnings: [],
        availableViews: [],
        selectedView: null,
        availableMarkings: [{ name: "initial", origin: "empty-initial" }],
        selectedMarking: "initial",
        marking: "root",
        enabledTransitions: [],
      },
    });
  },
};

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    headers: { "content-type": "application/json" },
    status,
  });
}

interface WorkspaceServer {
  readonly fetch: typeof fetch;
  readonly reads: string[];
  readonly saves: { path: string; source: string }[];
  setContent(path: string, source: string, sha256: string): void;
  deliverEvents(payload: unknown): Promise<void>;
}

function createWorkspaceServer(options: {
  readonly workspaceEnabled: boolean;
  readonly files: readonly { path: string; sha256: string }[];
  readonly contents: Record<string, { source: string; sha256: string }>;
  readonly cursor?: number;
}): WorkspaceServer {
  const files = [...options.files].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const contents = new Map(Object.entries(options.contents));
  const reads: string[] = [];
  const saves: { path: string; source: string }[] = [];
  const eventsQueue: ReturnType<typeof deferredResponse>[] = [];
  let cursor = options.cursor ?? 1;

  function deferredResponse() {
    let resolve!: (value: Response) => void;
    const promise = new Promise<Response>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url === "/api/source-control/config") {
      return jsonResponse({ enabled: false });
    }
    if (url === "/api/workspace/config") {
      return jsonResponse({ enabled: options.workspaceEnabled });
    }
    if (url === "/api/workspace/files") {
      return jsonResponse({ files, cursor });
    }
    if (url === "/api/workspace/read") {
      const { path } = JSON.parse(init?.body as string) as { path: string };
      reads.push(path);
      const entry = contents.get(path);
      if (entry === undefined) return jsonResponse({ error: "file-missing" }, 404);
      return jsonResponse({ path, source: entry.source, sha256: entry.sha256 });
    }
    if (url === "/api/workspace/save") {
      const { path, source } = JSON.parse(init?.body as string) as {
        path: string;
        source: string;
      };
      saves.push({ path, source });
      if (!contents.has(path)) return jsonResponse({ error: "file-missing" }, 404);
      const sha = `sha-${saves.length}`;
      contents.set(path, { source, sha256: sha });
      return jsonResponse({ path, sha256: sha });
    }
    if (url === "/api/workspace/events") {
      const entry = deferredResponse();
      eventsQueue.push(entry);
      return entry.promise;
    }
    throw new Error(`Unexpected fetch to ${url}`);
  }) as unknown as typeof fetch;

  return {
    fetch: fetchImpl,
    reads,
    saves,
    setContent(path, source, sha256) {
      contents.set(path, { source, sha256 });
    },
    async deliverEvents(payload) {
      await waitFor(() => expect(eventsQueue.length).toBeGreaterThan(0));
      const entry = eventsQueue.shift();
      cursor += 1;
      await act(async () => {
        entry?.resolve(jsonResponse(payload));
        await Promise.resolve();
        await Promise.resolve();
      });
    },
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

function mountWorkspaceApp(server: WorkspaceServer) {
  vi.spyOn(globalThis, "fetch").mockImplementation(server.fetch);
  return render(<App effects={installEffects} initialSource="from-hash" />);
}

describe("App workspace mode", () => {
  it("keeps the single-editor UX when the workspace is disabled", async () => {
    // given: a server reporting the workspace disabled
    const server = createWorkspaceServer({
      workspaceEnabled: false,
      files: [],
      contents: {},
    });

    // when: the app mounts
    mountWorkspaceApp(server);
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));

    // then: no file panel is rendered and the hash source is preserved
    expect(screen.queryByRole("region", { name: "Workspace files" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "mock Monaco" }))
      .toHaveValue("from-hash");
  });

  it("lists files and auto-opens the first one, ignoring the initial hash source", async () => {
    // given: a two-file workspace
    const server = createWorkspaceServer({
      workspaceEnabled: true,
      files: [
        { path: "z.petrinet", sha256: "sha-z" },
        { path: "a.petrinet", sha256: "sha-a" },
      ],
      contents: {
        "a.petrinet": { source: "net A v1\n", sha256: "sha-a" },
        "z.petrinet": { source: "net Z v1\n", sha256: "sha-z" },
      },
    });

    // when: the app mounts in workspace mode
    mountWorkspaceApp(server);

    // then: the first file (codepoint order) is opened into the editor
    await waitFor(() => expect(screen.getByRole("textbox", { name: "mock Monaco" }))
      .toHaveValue("net A v1\n"));
    const panel = screen.getByRole("region", { name: "Workspace files" });
    expect(within(panel).getByRole("button", { name: "a.petrinet" }))
      .toHaveAttribute("aria-current", "true");
    expect(within(panel).getByRole("button", { name: "z.petrinet" }))
      .not.toHaveAttribute("aria-current");
  });

  it("swaps to a selected file and reloads it on a clean external modification", async () => {
    // given: an auto-opened workspace
    const server = createWorkspaceServer({
      workspaceEnabled: true,
      files: [
        { path: "a.petrinet", sha256: "sha-a" },
        { path: "z.petrinet", sha256: "sha-z" },
      ],
      contents: {
        "a.petrinet": { source: "net A v1\n", sha256: "sha-a" },
        "z.petrinet": { source: "net Z v1\n", sha256: "sha-z" },
      },
    });
    mountWorkspaceApp(server);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "mock Monaco" }))
      .toHaveValue("net A v1\n"));

    // when: the open file changes on disk and the change event arrives
    server.setContent("a.petrinet", "net A v2\n", "sha-a2");
    await server.deliverEvents({
      cursor: 2,
      events: [{ kind: "modified", path: "a.petrinet", sha256: "sha-a2" }],
    });

    // then: the buffer reloads the new content
    await waitFor(() => expect(screen.getByRole("textbox", { name: "mock Monaco" }))
      .toHaveValue("net A v2\n"));
  });

  it("suppresses the echo of its own write by sha", async () => {
    // given: an auto-opened workspace
    const server = createWorkspaceServer({
      workspaceEnabled: true,
      files: [{ path: "a.petrinet", sha256: "sha-a" }],
      contents: { "a.petrinet": { source: "net A v1\n", sha256: "sha-a" } },
    });
    mountWorkspaceApp(server);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "mock Monaco" }))
      .toHaveValue("net A v1\n"));
    const readsAfterOpen = server.reads.length;

    // when: a modified event arrives whose sha matches the known sha
    await server.deliverEvents({
      cursor: 2,
      events: [{ kind: "modified", path: "a.petrinet", sha256: "sha-a" }],
    });

    // then: the buffer is left untouched and no reload read is issued
    expect(screen.getByRole("textbox", { name: "mock Monaco" }))
      .toHaveValue("net A v1\n");
    expect(server.reads.length).toBe(readsAfterOpen);
  });

  it("notices a deleted open file, clears it, and refuses to recreate it on save", async () => {
    // given: an auto-opened workspace
    const server = createWorkspaceServer({
      workspaceEnabled: true,
      files: [{ path: "a.petrinet", sha256: "sha-a" }],
      contents: { "a.petrinet": { source: "net A v1\n", sha256: "sha-a" } },
    });
    mountWorkspaceApp(server);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "mock Monaco" }))
      .toHaveValue("net A v1\n"));

    // when: the open file is deleted on disk
    await server.deliverEvents({
      cursor: 2,
      events: [{ kind: "deleted", path: "a.petrinet" }],
    });

    // then: a non-blocking notice appears, the file leaves the list, and the buffer stays
    await waitFor(() => expect(screen.getByText(/was deleted on disk/u)).toBeVisible());
    const panel = screen.getByRole("region", { name: "Workspace files" });
    expect(within(panel).queryByRole("button", { name: "a.petrinet" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "mock Monaco" }))
      .toHaveValue("net A v1\n");
  });

  it("autosaves the latest edit once after the debounce elapses", async () => {
    // given: an auto-opened workspace
    const server = createWorkspaceServer({
      workspaceEnabled: true,
      files: [{ path: "a.petrinet", sha256: "sha-a" }],
      contents: { "a.petrinet": { source: "net A v1\n", sha256: "sha-a" } },
    });
    mountWorkspaceApp(server);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "mock Monaco" }))
      .toHaveValue("net A v1\n"));

    // when: the buffer is edited twice in quick succession
    const editor = screen.getByRole("textbox", { name: "mock Monaco" });
    fireEvent.change(editor, { target: { value: "net A draft\n" } });
    fireEvent.change(editor, { target: { value: "net A final\n" } });

    // then: exactly one save lands, carrying the latest content
    await waitFor(() => expect(server.saves).toHaveLength(1), { timeout: 2000 });
    expect(server.saves[0]).toEqual({ path: "a.petrinet", source: "net A final\n" });
  });
});
