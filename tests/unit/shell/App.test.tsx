import "@testing-library/jest-dom/vitest";

import type { ChangeEvent } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: undefined,
  });
});

const appMonacoHarness = vi.hoisted(() => {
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
  // The mock needs React inside the hoisted factory so no uninitialized binding is captured.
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
        props.onMount(appMonacoHarness.editor, appMonacoHarness.monaco);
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
import { parseNet, type Marking } from "@velocitron/core";

import { App } from "../../../src/browser/App.js";
import {
  FIRING_ANIMATION_PHASES,
  type CanvasPresentation,
} from "../../../src/browser/components/CanvasPanel.js";
import { ANIMATIONS_PREFERENCE_KEY } from "../../../src/browser/state/preferences.js";
import type { SimulatorEffects } from "../../../src/browser/state/effects.js";
import {
  encodeShareFragment,
  loadInitialSharedSource,
} from "../../../src/browser/share/index.js";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

const presentation: CanvasPresentation = {
  canvas: { width: 320, height: 180 },
  places: [{
    id: "p",
    label: "Place P",
    description: "one token",
    accepts: ["token"],
    center: { x: 80, y: 80 },
    size: { width: 96, height: 64 },
    tokenCount: 1,
    tokens: [{ type: "token", data: { id: "p-1" } }],
  }],
  transitions: [{
    id: "t",
    label: "Transition T",
    description: "enabled",
    handler: "move@sim",
    center: { x: 240, y: 80 },
    size: { width: 32, height: 72 },
    enabled: true,
  }],
  arcs: [{
    id: "a",
    label: "Arc A",
    description: "consume token",
    source: { kind: "place", id: "p" },
    target: { kind: "transition", id: "t" },
    mode: "consume",
    type: "token",
    weight: 1,
    points: [{ x: 128, y: 80 }, { x: 224, y: 80 }],
  }],
  marking: [{
    place: "p",
    summary: "one token",
    tokenCount: 1,
    tokens: [{ type: "token", data: { id: "p-1" } }],
  }],
  enabledTransitions: ["t"],
};

const consumeArc = presentation.arcs[0] as CanvasPresentation["arcs"][number];

/** Every arc mode the firing animation must route (or refuse to route). */
const firingPresentation: CanvasPresentation = {
  ...presentation,
  places: [
    ...presentation.places,
    {
      id: "q",
      label: "Place Q",
      description: "output",
      accepts: ["token"],
      center: { x: 400, y: 80 },
      size: { width: 96, height: 64 },
      tokenCount: 0,
      tokens: [],
    },
  ],
  arcs: [
    consumeArc,
    { ...consumeArc, id: "r", label: "Arc R", description: "read token", mode: "read" },
    { ...consumeArc, id: "i", label: "Arc I", description: "no token", mode: "inhibit" },
    {
      ...consumeArc,
      id: "o",
      label: "Arc O",
      description: "produce token",
      mode: "produce",
      source: { kind: "transition", id: "t" },
      target: { kind: "place", id: "q" },
      points: [{ x: 256, y: 80 }, { x: 352, y: 80 }],
    },
  ],
};

const effects: SimulatorEffects<{ id: string }, { id: string }, string, string> = {
  resolveRevision({ revision, source, dispatch }) {
    if (source === "valid") {
      dispatch({
        type: "install-resolved",
        revision,
        installation: {
          net: { id: "net" },
          geometry: { id: "geometry" },
          warnings: [{
            kind: "synthetic-handler",
            message: "Transition handlers are synthetic in structural mode.",
          }],
          availableViews: ["default", "wide"],
          selectedView: "default",
          availableMarkings: [
            { name: "initial", origin: "empty-initial" },
            { name: "ready", origin: "named" },
          ],
          selectedMarking: "initial",
          marking: "root",
          enabledTransitions: ["t"],
        },
      });
      return;
    }
    dispatch({
      type: "compile-rejected",
      revision,
      diagnostics: [{
        code: "PN101",
        message: "invalid source",
        span: {
          source: "simulator.petrinet",
          start: { byteOffset: 0, line: 1, column: 1 },
          end: { byteOffset: 0, line: 1, column: 1 },
        },
      }],
    });
  },
};

describe("App shell", () => {
  it("exposes named live, editor, canvas, warning, details, and history regions", async () => {
    render(
      <App
        effects={effects}
        initialSource="valid"
        presentSnapshot={() => presentation}
      />,
    );
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));

    expect(screen.getByRole("main")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Source and diagnostics" }))
      .toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Read-only Petri net canvas" }))
      .toHaveAttribute("data-read-only", "true");
    expect(screen.getByRole("heading", { name: "Warnings" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Details" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "History" })).toBeVisible();
    expect(screen.getByText("Transition handlers are synthetic in structural mode."))
      .toBeVisible();
    expect(screen.getByRole("heading", { name: "Current marking" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Enabled transitions" })).toBeVisible();
    expect(screen.getByRole("separator", { name: "Resize lower inspector" }))
      .toHaveAttribute("aria-valuenow", "30");
  });

  it("hides a zero token badge without dropping the accessible count", async () => {
    // given
    const rendered = render(
      <App
        effects={effects}
        initialSource="valid"
        presentSnapshot={() => ({
          ...presentation,
          places: [{
            ...(presentation.places[0] as CanvasPresentation["places"][number]),
            description: "no tokens",
            tokenCount: 0,
            tokens: [],
          }],
        })}
      />,
    );

    // when
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));

    // then
    const place = screen.getByRole("button", { name: "Place Place P, 0 tokens" });
    expect(place).toHaveAccessibleName("Place Place P, 0 tokens");
    expect(rendered.container.querySelector(".canvas-token-count")).toBeNull();
  });

  it("renders semantic canvas elements, exact routed geometry, special arc modes, and token JSON", async () => {
    const modes = ["consume", "read", "inhibit", "produce"] as const;
    const arcs = modes.map((mode, index) => ({
      ...(presentation.arcs[0] as CanvasPresentation["arcs"][number]),
      id: `arc-${mode}`,
      label: `${mode} example`,
      description: `${mode} packet`,
      mode,
      type: "packet",
      ...(mode === "consume" ? { predicate: { cel: 'ppm > 1000' } } : {}),
      ...(mode === "read" ? { predicate: { handler: "gate-open" } } : {}),
      points: [
        { x: 80, y: 80 },
        { x: 176, y: 80 + index * 12 },
        { x: 240, y: 80 },
      ],
    }));
    const rendered = render(
      <App
        effects={effects}
        initialSource="valid"
        presentSnapshot={() => ({
          ...presentation,
          canvas: { width: 1_200, height: 800 },
          places: [{
            ...(presentation.places[0] as CanvasPresentation["places"][number]),
            accepts: ["packet"],
          }],
          arcs,
        })}
      />,
    );
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));

    const place = await screen.findByRole("button", { name: "Place Place P, 1 token" });
    expect(within(place).getByText("⟨packet⟩")).toBeVisible();
    expect(screen.getByText("move@sim()")).toBeVisible();
    fireEvent.focus(place);
    const tooltip = screen.getByRole("tooltip");
    expect(place).toHaveAttribute("aria-describedby", tooltip.id);
    expect(within(tooltip).getByLabelText("Token JSON for Place P"))
      .toHaveTextContent('"id": "p-1"');
    expect(tooltip).toHaveTextContent("place: p");

    const inscriptions = {
      consume: "packet",
      read: "read packet",
      inhibit: "no packet",
      produce: "packet",
    } as const;
    for (const mode of modes) {
      const label = screen.getByRole("button", {
        name: `${mode} arc ${mode} example: ${mode} packet`,
      });
      expect(label).toBeVisible();
      expect(within(label).getByText(inscriptions[mode], { exact: true })).toBeVisible();
    }
    expect(within(screen.getByRole("button", {
      name: "consume arc consume example: consume packet",
    })).getByText("ppm > 1000")).toBeVisible();
    expect(within(screen.getByRole("button", {
      name: "read arc read example: read packet",
    })).getByText("gate-open()")).toBeVisible();
    expect(rendered.container.querySelector("path.canvas-arc-consume"))
      .toHaveAttribute("d", "M 128 80 L 176 80 L 224 80");
    expect(rendered.container.querySelector('[data-testid="rf__node-canvas-extent:max"]'))
      .toHaveStyle({ transform: "translate(1199px,799px)" });
    expect((rendered.container.querySelector(".react-flow__viewport") as HTMLElement).style.transform)
      .toContain("scale(0.1)");
  });

  it("omits generic token inscriptions from places and arcs", async () => {
    // given: a generic-token place plus generic arcs in every mode, one
    // weighted and one predicated
    const rendered = render(
      <App
        effects={effects}
        initialSource="valid"
        presentSnapshot={() => ({
          ...presentation,
          arcs: [
            consumeArc,
            { ...consumeArc, id: "r", label: "Arc R", description: "read token", mode: "read" as const },
            { ...consumeArc, id: "i", label: "Arc I", description: "no token", mode: "inhibit" as const },
            { ...consumeArc, id: "o", label: "Arc O", description: "produce token", mode: "produce" as const },
            { ...consumeArc, id: "w", label: "Arc W", description: "consume token × 2", weight: 2 },
            {
              ...consumeArc,
              id: "g",
              label: "Arc G",
              description: "consume token if ppm > 1000",
              predicate: { cel: "ppm > 1000" },
            },
          ],
        })}
      />,
    );

    // when
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));

    // then: a place accepting only the generic token color drops its accepts row
    const place = screen.getByRole("button", { name: "Place Place P, 1 token" });
    expect(within(place).queryByText("⟨token⟩")).toBeNull();
    // and: unadorned generic consume/produce arcs render no label at all
    expect(screen.queryByRole("button", { name: "consume arc Arc A: consume token" }))
      .toBeNull();
    expect(screen.queryByRole("button", { name: "produce arc Arc O: produce token" }))
      .toBeNull();
    // and: read/inhibit arcs keep their mode word without the generic color
    expect(within(screen.getByRole("button", { name: "read arc Arc R: read token" }))
      .getByText("read", { exact: true })).toBeVisible();
    expect(within(screen.getByRole("button", { name: "inhibit arc Arc I: no token" }))
      .getByText("no", { exact: true })).toBeVisible();
    // and: a weight survives the omission
    expect(within(screen.getByRole("button", { name: "consume arc Arc W: consume token × 2" }))
      .getByText("× 2", { exact: true })).toBeVisible();
    // and: a predicated generic arc keeps its predicate but drops the type line
    const predicated = screen.getByRole("button", {
      name: "consume arc Arc G: consume token if ppm > 1000",
    });
    expect(within(predicated).getByText("ppm > 1000")).toBeVisible();
    expect(predicated.querySelector(".arc-inscription-type")).toBeNull();
    // and: only the four labelled arcs render label buttons
    expect(rendered.container.querySelectorAll(".arc-mode-label")).toHaveLength(4);
  });

  it("omits JSON when all place tokens carry only color", async () => {
    // given
    render(
      <App
        effects={effects}
        initialSource="valid"
        presentSnapshot={() => ({
          ...presentation,
          places: [{
            ...(presentation.places[0] as CanvasPresentation["places"][number]),
            description: "packet × 2",
            tokenCount: 2,
            tokens: [
              { type: "packet", data: {} },
              { type: "packet", data: {} },
            ],
          }],
        })}
      />,
    );

    // when
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));
    fireEvent.focus(await screen.findByRole("button", {
      name: "Place Place P, 2 tokens",
    }));

    // then
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toHaveTextContent("packet × 2");
    expect(within(tooltip).queryByText("2 tokens")).not.toBeInTheDocument();
    expect(within(tooltip).queryByLabelText("Token JSON for Place P"))
      .not.toBeInTheDocument();
  });

  it("filters color-only tokens from mixed token JSON", async () => {
    // given
    render(
      <App
        effects={effects}
        initialSource="valid"
        presentSnapshot={() => ({
          ...presentation,
          places: [{
            ...(presentation.places[0] as CanvasPresentation["places"][number]),
            description: "packet × 2",
            tokenCount: 2,
            tokens: [
              { type: "packet", data: {} },
              { type: "packet", data: { id: "packet-1" } },
            ],
          }],
        })}
      />,
    );

    // when
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));
    fireEvent.focus(await screen.findByRole("button", {
      name: "Place Place P, 2 tokens",
    }));

    // then
    const tooltip = screen.getByRole("tooltip");
    const json = within(tooltip).getByLabelText("Token JSON for Place P");
    expect(tooltip).toHaveTextContent("1 token with data");
    expect(json).toHaveTextContent('"id": "packet-1"');
    expect(json.textContent?.match(/"type": "packet"/gu)).toHaveLength(1);
  });

  it("renders non-JSON custom token values without throwing", async () => {
    const token: { count: bigint; self?: unknown } = { count: 42n };
    token.self = token;
    const shared = { value: "repeated" };
    render(
      <App
        effects={effects}
        initialSource="valid"
        presentSnapshot={() => ({
          ...presentation,
          places: [{
            ...(presentation.places[0] as CanvasPresentation["places"][number]),
            tokens: [token, { left: shared, right: shared }],
          }],
        })}
      />,
    );
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));

    fireEvent.focus(await screen.findByRole("button", {
      name: "Place Place P, 1 token",
    }));
    const json = screen.getByLabelText("Token JSON for Place P");
    expect(json).toHaveTextContent("42n");
    expect(json).toHaveTextContent("[Circular]");
    expect(json.textContent?.match(/"value": "repeated"/gu)).toHaveLength(2);
  });

  it("fires an enabled canvas transition by pointer, Enter, and Space", async () => {
    const user = userEvent.setup();
    const onFireRequested = vi.fn();
    render(
      <App
        effects={effects}
        initialSource="valid"
        onFireRequested={onFireRequested}
        presentSnapshot={() => presentation}
      />,
    );
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));

    const transition = await screen.findByRole("button", {
      name: "Transition Transition T, enabled. Activate to fire",
    });
    expect(transition).not.toHaveAttribute("aria-describedby");
    expect(transition.querySelector(".canvas-transition-state")).toBeNull();
    fireEvent.mouseEnter(transition);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    await user.click(transition);
    transition.focus();
    await user.keyboard("{Enter}");
    await user.keyboard(" ");

    expect(onFireRequested).toHaveBeenCalledTimes(3);
    expect(onFireRequested).toHaveBeenLastCalledWith({
      revision: 0,
      transitionId: "t",
      cursor: 0,
    });
  });

  it("locks simulation on edit while preserving selection and read-only viewport controls", async () => {
    const onFireRequested = vi.fn();
    render(
      <App
        effects={effects}
        initialSource="valid"
        onFireRequested={onFireRequested}
        presentSnapshot={() => presentation}
      />,
    );
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));

    fireEvent.focus(screen.getByRole("button", { name: "Transition T" }));
    const controls = screen.getByRole("navigation", { name: "Simulation controls" });
    const fire = within(controls).getByRole("button", { name: "Fire selected transition" });
    expect(fire).toHaveAttribute("aria-disabled", "false");
    fireEvent.click(fire);
    expect(onFireRequested).toHaveBeenCalledWith({
      revision: 0,
      transitionId: "t",
      cursor: 0,
    });

    fireEvent.change(screen.getByRole("textbox", { name: "mock Monaco" }), {
      target: { value: "invalid" },
    });
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Showing last valid revision 0"));

    expect(fire).toHaveAttribute("aria-disabled", "true");
    expect(within(controls).getByRole("button", { name: "Reset marking" }))
      .toHaveAttribute("aria-disabled", "true");
    expect(within(controls).getByRole("button", { name: "Rewind" }))
      .toHaveAttribute("aria-disabled", "true");
    expect(within(controls).getByRole("combobox", { name: "Marking" })).toBeDisabled();
    expect(within(controls).getByRole("button", { name: "Reset pan and zoom" }))
      .toHaveAttribute("aria-disabled", "false");
    expect(screen.getByText("Last valid revision 0")).toBeVisible();
    expect(screen.getAllByText("Retained content from last valid revision 0."))
      .toHaveLength(3);
    expect(screen.getByRole("heading", {
      name: "Marking at last valid revision 0",
    })).toBeVisible();
    expect(screen.getByRole("heading", {
      name: "Enabled transitions at last valid revision 0",
    })).toBeVisible();
    expect(within(controls).queryByRole("button", { name: /Fork/ }))
      .not.toBeInTheDocument();
    const staleCanvasTransition = screen.getByRole("button", {
      name: "Transition Transition T, enabled",
    });
    expect(staleCanvasTransition).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(staleCanvasTransition);
    fireEvent.keyDown(staleCanvasTransition, { key: "Enter" });
    fireEvent.keyDown(staleCanvasTransition, { key: " " });
    expect(onFireRequested).toHaveBeenCalledTimes(1);

  });

  it("keeps a disabled transition focusable and blocks every activation path", async () => {
    const onFireRequested = vi.fn();
    render(
      <App
        effects={effects}
        initialSource="valid"
        onFireRequested={onFireRequested}
        presentSnapshot={() => ({
          ...presentation,
          enabledTransitions: [],
        })}
      />,
    );
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));

    const transition = screen.getByRole("button", {
      name: "Transition Transition T, disabled",
    });
    fireEvent.focus(transition);
    expect(transition).not.toHaveAttribute("aria-describedby");
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    const fire = screen.getByRole("button", {
      name: "Fire selected transition",
    });
    expect(fire).toHaveAttribute("aria-disabled", "true");
    expect(fire).not.toBeDisabled();
    fire.focus();
    expect(fire).toHaveFocus();
    expect(screen.getByText("Transition t is not enabled at this marking."))
      .toBeVisible();
    fireEvent.keyDown(fire, { key: "Enter" });
    fireEvent.keyUp(fire, { key: "Enter" });
    fireEvent.keyDown(fire, { key: " " });
    fireEvent.keyUp(fire, { key: " " });
    fireEvent.click(fire);
    expect(onFireRequested).not.toHaveBeenCalled();
  });

  it("keeps place tooltips visible until hover and focus both end without list-hover selection", async () => {
    render(
      <App
        effects={effects}
        onFireRequested={vi.fn()}
        initialSource="valid"
        presentSnapshot={() => presentation}
      />,
    );
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));

    const place = screen.getByRole("button", { name: "Place Place P, 1 token" });
    fireEvent.mouseEnter(place);
    expect(screen.getByRole("tooltip")).toHaveTextContent("place: p");
    fireEvent.focus(place);
    fireEvent.mouseLeave(place);
    expect(screen.getByRole("tooltip")).toHaveTextContent("place: p");
    fireEvent.blur(place);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    fireEvent.focus(place);
    fireEvent.mouseEnter(place);
    fireEvent.blur(place);
    expect(screen.getByRole("tooltip")).toHaveTextContent("place: p");
    fireEvent.mouseLeave(place);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    const canvasTransition = screen.getByRole("button", {
      name: "Transition Transition T, enabled. Activate to fire",
    });
    fireEvent.mouseEnter(canvasTransition);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    fireEvent.focus(canvasTransition);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    fireEvent.focus(screen.getByRole("button", { name: "Transition T" }));
    const fire = screen.getByRole("button", { name: "Fire selected transition" });
    expect(fire).toHaveAttribute("aria-disabled", "false");
    const arc = screen.getByRole("button", { name: "Arc A" });
    fireEvent.mouseEnter(arc);
    expect(fire).toHaveAttribute("aria-disabled", "false");
    expect(screen.queryByText("arc: a")).not.toBeInTheDocument();
  });

  it("tags successive view callbacks with increasing same-revision generations", async () => {
    const onViewRequested = vi.fn();
    render(
      <App
        effects={effects}
        initialSource="valid"
        onViewRequested={onViewRequested}
        presentSnapshot={() => presentation}
      />,
    );
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));
    const view = screen.getByRole("combobox", { name: "View" });
    fireEvent.change(view, { target: { value: "wide" } });
    fireEvent.change(view, { target: { value: "default" } });
    expect(onViewRequested).toHaveBeenNthCalledWith(1, {
      revision: 0,
      viewName: "wide",
      generation: 1,
    });
    expect(onViewRequested).toHaveBeenNthCalledWith(2, {
      revision: 0,
      viewName: "default",
      generation: 2,
    });
  });
  it("installs a concrete view completion without requiring a notification callback", async () => {
    const resolveView = vi.fn(async ({ selectedView }: { readonly selectedView: string }) => ({
      geometry: { id: `geometry-${selectedView}` },
      warnings: [],
    }));
    render(
      <App
        effects={{ ...effects, resolveView }}
        initialSource="valid"
        presentSnapshot={() => presentation}
      />,
    );
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));
    const view = screen.getByRole("combobox", { name: "View" });
    fireEvent.change(view, { target: { value: "wide" } });

    await waitFor(() => expect(view).toHaveValue("wide"));
    expect(resolveView).toHaveBeenCalledWith(expect.objectContaining({
      revision: 0,
      selectedView: "wide",
      signal: expect.any(AbortSignal),
    }));
  });

  it("consumes synchronous fire results from a custom adapter", async () => {
    const net = parseNet({
      name: "flow",
      places: [
        { name: "input", accepts: ["token"] },
        { name: "output", accepts: ["token"] },
      ],
      transitions: [{ name: "go" }],
      arcs: [
        {
          from: { place: "input" },
          to: { transition: "go" },
          consume: { type: "token" },
        },
        {
          from: { transition: "go" },
          to: { place: "output" },
          produce: { type: "token", destination: "output" },
        },
      ],
      initialMarking: {
        input: [{ type: "token", data: {} }],
      },
    });
    const fire = vi.fn(() => ({
      marking: { output: [{ type: "token", data: {} }] } satisfies Marking,
      firing: "completed",
      enabledTransitions: [],
    }));
    const coreEffects: SimulatorEffects<typeof net, { id: string }, Marking, string> = {
      resolveRevision({ revision, dispatch }) {
        dispatch({
          type: "install-resolved",
          revision,
          installation: {
            net,
            geometry: { id: "geometry" },
            warnings: [],
            availableViews: [],
            selectedView: null,
            availableMarkings: [{ name: "initial", origin: "authored-initial" }],
            selectedMarking: "initial",
            marking: net.initialMarking ?? {},
            enabledTransitions: ["go"],
          },
        });
      },
      fire,
    };
    const rendered = render(
      <App
        effects={coreEffects}
        initialSource="valid"
        presentSnapshot={(snapshot) => ({
          canvas: { width: 320, height: 180 },
          places: [{
            id: "input",
            label: "input",
            description: "one token",
            accepts: ["token"],
            center: { x: 80, y: 80 },
            size: { width: 96, height: 64 },
            tokenCount: snapshot.marking.input?.length ?? 0,
            tokens: snapshot.marking.input ?? [],
          }],
          transitions: [{
            id: "go",
            label: "go",
            description: "enabled",
            center: { x: 240, y: 80 },
            size: { width: 32, height: 72 },
            enabled: snapshot.enabledTransitions.includes("go"),
          }],
          arcs: [],
          marking: [{
            place: "input",
            summary: "one token",
            tokenCount: snapshot.marking.input?.length ?? 0,
            tokens: snapshot.marking.input ?? [],
          }],
          enabledTransitions: snapshot.enabledTransitions,
        })}
      />,
    );
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));

    const transition = screen.getByRole("button", { name: "go" });
    fireEvent.focus(transition);
    fireEvent.click(screen.getByRole("button", { name: "Fire selected transition" }));

    expect(fire).toHaveBeenCalledWith({
      revision: 0,
      marking: net.initialMarking,
      transitionId: "go",
      attempt: 0,
    });
    expect(screen.getByRole("button", { name: "Fire selected transition" }))
      .toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText("Completed fire 1")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Root marking" }));
    expect(screen.getByRole("button", { name: "Root marking" }))
      .toHaveAttribute("aria-current", "step");
    expect(screen.getByRole("button", { name: "Forward" }))
      .toHaveAttribute("aria-disabled", "false");

    const rewoundTransition = await screen.findByRole("button", {
      name: "Transition go, enabled. Activate to fire",
    });
    fireEvent.click(rewoundTransition);
    expect(fire).toHaveBeenCalledTimes(2);
    expect(fire).toHaveBeenLastCalledWith({
      revision: 0,
      marking: net.initialMarking,
      transitionId: "go",
      attempt: 0,
    });
    expect(screen.getAllByText("Completed fire 1")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Forward" }))
      .toHaveAttribute("aria-disabled", "true");
    const lockedEffects: typeof coreEffects = {
      resolveRevision() {
        // Retaining the last canvas while this adapter is unresolved locks history.
      },
    };
    rendered.rerender(
      <App
        effects={lockedEffects}
        initialSource="valid"
        presentSnapshot={() => presentation}
      />,
    );
    const lockedRoot = screen.getByRole("button", { name: "Root marking" });
    expect(lockedRoot).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(lockedRoot);
    expect(screen.getByRole("button", { name: "Completed fire 1" }))
      .toHaveAttribute("aria-current", "step");
  });

  it("reverts a failed concrete view selection to retained geometry", async () => {
    const resolveView = vi.fn(async () => {
      throw new Error("layout failed");
    });
    render(
      <App
        effects={{ ...effects, resolveView }}
        initialSource="valid"
        presentSnapshot={() => presentation}
      />,
    );
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));
    const view = screen.getByRole("combobox", { name: "View" });
    fireEvent.change(view, { target: { value: "wide" } });

    await waitFor(() => expect(view).toHaveValue("default"));
    expect(screen.getByRole("status")).toHaveTextContent(
      'View "wide" could not be prepared. Layout error: "layout failed". The previous geometry remains in use.',
    );
    expect(screen.getByRole("button", { name: "Reset marking" }))
      .toHaveAttribute("aria-disabled", "false");
    expect(resolveView).toHaveBeenCalledOnce();
  });

  it("invalidates ready controls synchronously when the effects adapter is replaced", async () => {
    const onFireRequested = vi.fn();
    const rendered = render(
      <App
        effects={effects}
        initialSource="valid"
        onFireRequested={onFireRequested}
        presentSnapshot={() => presentation}
      />,
    );
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));
    fireEvent.focus(screen.getByRole("button", { name: "Transition T" }));
    expect(screen.getByRole("button", { name: "Fire selected transition" }))
      .toHaveAttribute("aria-disabled", "false");

    const missingSessionFire = vi.fn(() => {
      throw new Error("missing session");
    });
    const replacement: typeof effects = {
      resolveRevision() {
        // Deliberately unresolved: controls must lock before this adapter is usable.
      },
      fire: missingSessionFire,
    };
    rendered.rerender(
      <App
        effects={replacement}
        initialSource="valid"
        onFireRequested={onFireRequested}
        presentSnapshot={() => presentation}
      />,
    );

    const fire = screen.getByRole("button", { name: "Fire selected transition" });
    expect(fire).toHaveAttribute("aria-disabled", "true");
    expect(() => fireEvent.click(fire)).not.toThrow();
    expect(missingSessionFire).not.toHaveBeenCalled();
    expect(onFireRequested).not.toHaveBeenCalled();
  });

  it("aborts and owner-gates an in-flight view when effects are replaced at the same revision", async () => {
    const staleView = deferred<{
      readonly geometry: { readonly id: string };
      readonly warnings: readonly [];
    }>();
    const replacementView = deferred<{
      readonly geometry: { readonly id: string };
      readonly warnings: readonly [];
    }>();
    const firstResolveView = vi.fn(
      (_request: { readonly signal: AbortSignal }) => staleView.promise,
    );
    const replacementResolveView = vi.fn(
      (_request: { readonly signal: AbortSignal }) => replacementView.promise,
    );
    const firstEffects: typeof effects = {
      ...effects,
      resolveView: firstResolveView,
    };
    const replacementEffects: typeof effects = {
      ...effects,
      resolveRevision(request) {
        return effects.resolveRevision({
          ...request,
          dispatch(action) {
            request.dispatch(
              action.type === "install-resolved"
                ? {
                    ...action,
                    installation: {
                      ...action.installation,
                      geometry: { id: "replacement-revision" },
                    },
                  }
                : action,
            );
          },
        });
      },
      resolveView: replacementResolveView,
    };
    const geometryIds: string[] = [];
    const presentSnapshot = (
      snapshot: { readonly geometry: { readonly id: string } },
    ): CanvasPresentation => {
      geometryIds.push(snapshot.geometry.id);
      return presentation;
    };
    const rendered = render(
      <App
        effects={firstEffects}
        initialSource="valid"
        presentSnapshot={presentSnapshot}
      />,
    );
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));
    const view = screen.getByRole("combobox", { name: "View" });
    fireEvent.change(view, { target: { value: "wide" } });
    expect(firstResolveView).toHaveBeenCalledOnce();

    rendered.rerender(
      <App
        effects={replacementEffects}
        initialSource="valid"
        presentSnapshot={presentSnapshot}
      />,
    );
    await waitFor(() => expect(geometryIds.at(-1)).toBe("replacement-revision"));
    const staleSignal = firstResolveView.mock.calls[0]?.[0].signal;
    expect(staleSignal?.aborted).toBe(true);

    fireEvent.change(view, { target: { value: "wide" } });
    expect(replacementResolveView).toHaveBeenCalledOnce();
    await act(async () => {
      staleView.resolve({ geometry: { id: "stale-view" }, warnings: [] });
      await staleView.promise;
    });
    expect(geometryIds.at(-1)).toBe("replacement-revision");

    await act(async () => {
      replacementView.resolve({ geometry: { id: "replacement-view" }, warnings: [] });
      await replacementView.promise;
    });
    await waitFor(() => expect(geometryIds.at(-1)).toBe("replacement-view"));
  });

  it("never sends a generic array-shaped snapshot through the core presenter", async () => {
    let staleInstall: (() => void) | null = null;
    const genericEffects: SimulatorEffects<
      { places: unknown[]; transitions: unknown[]; arcs: unknown[] },
      { id: string },
      string,
      string
    > = {
      resolveRevision({ revision, dispatch }) {
        staleInstall = () => dispatch({
          type: "install-resolved",
          revision,
          installation: {
            net: { places: [], transitions: [], arcs: [{ stale: true }] },
            geometry: { id: "stale-custom" },
            warnings: [],
            availableViews: [],
            selectedView: null,
            availableMarkings: [{ name: "initial", origin: "empty-initial" }],
            selectedMarking: "initial",
            marking: "stale-custom",
            enabledTransitions: [],
          },
        });
        dispatch({
          type: "install-resolved",
          revision,
          installation: {
            net: { places: [], transitions: [], arcs: [{}] },
            geometry: { id: "custom" },
            warnings: [],
            availableViews: [],
            selectedView: null,
            availableMarkings: [{ name: "initial", origin: "empty-initial" }],
            selectedMarking: "initial",
            marking: "custom",
            enabledTransitions: [],
          },
        });
      },
    };

    const rendered = render(<App effects={genericEffects} initialSource="valid" />);
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));
    expect(screen.getByText("No installed net details.")).toBeVisible();
    expect(() => rendered.rerender(<App initialSource="valid" />)).not.toThrow();
    act(() => {
      staleInstall?.();
    });
    expect(screen.getByRole("status")).toHaveTextContent("Compiling revision 0");
    expect(screen.getByText("No installed net details.")).toBeVisible();
  });

  it("loads the initial shared fragment once and does not re-import later hash changes", async () => {
    window.history.replaceState(null, "", `/simulator${encodeShareFragment("valid")}`);
    const rendered = render(
      <App
        effects={effects}
        initialSource="invalid"
        presentSnapshot={() => presentation}
      />,
    );
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));
    expect(screen.getByRole("textbox", { name: "mock Monaco" })).toHaveValue("valid");

    window.history.replaceState(null, "", encodeShareFragment("invalid"));
    rendered.rerender(
      <App
        effects={effects}
        initialSource="invalid"
        presentSnapshot={() => presentation}
      />,
    );
    expect(screen.getByRole("textbox", { name: "mock Monaco" })).toHaveValue("valid");
  });

  it("reports a committed external replacement in the next source-control poll", async () => {
    // given: a controllable enabled source-control transport and a ready simulator
    const pollCalls: Array<{
      readonly body: Record<string, unknown>;
      readonly signal: AbortSignal;
      readonly result: ReturnType<typeof deferred<Response>>;
    }> = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      async (input, init) => {
        if (String(input) === "/api/source-control/config") {
          return new Response(JSON.stringify({ enabled: true }), {
            headers: { "content-type": "application/json" },
          });
        }
        const result = deferred<Response>();
        const signal = init?.signal as AbortSignal;
        pollCalls.push({
          body: JSON.parse(init?.body as string) as Record<string, unknown>,
          signal,
          result,
        });
        signal.addEventListener("abort", () => {
          result.reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
        return result.promise;
      },
    );
    const rendered = render(
      <App
        effects={effects}
        initialSource="valid"
        presentSnapshot={() => presentation}
      />,
    );
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));
    await waitFor(() => expect(pollCalls.some((call) => !call.signal.aborted)).toBe(true));
    const activePoll = [...pollCalls].reverse().find((call) => !call.signal.aborted);
    const exactSource = "net External {\r\n\t// exact 🦉  \r\n}\r\n";

    // when: the active poll returns a matching replace-source command
    activePoll?.result.resolve(new Response(JSON.stringify({
      ok: true,
      command: {
        commandId: "command-app",
        kind: "replace-source",
        expectedRevision: 0,
        source: exactSource,
      },
    }), { headers: { "content-type": "application/json" } }));

    // then: the reducer installs exact text and the next published state reports applied
    await waitFor(() => expect(screen.getByRole("textbox", { name: "mock Monaco" }))
      .toHaveValue(exactSource.replaceAll("\r\n", "\n")));
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 1 has 1 compiler diagnostic."));
    await waitFor(() => expect(pollCalls.some((call) => {
      const completion = call.body.completion as
        | { commandId?: unknown; status?: unknown }
        | undefined;
      return call.body.revision === 1 &&
        call.body.source === exactSource &&
        completion?.commandId === "command-app" &&
        completion.status === "applied";
    })).toBe(true));
    const report = pollCalls.find((call) => {
      const completion = call.body.completion as
        | { commandId?: unknown; status?: unknown }
        | undefined;
      return completion?.commandId === "command-app";
    });
    expect(report?.body.sessionId).toEqual(expect.any(String));
    expect(report?.body.sourceId).toBe("simulator.petrinet");

    rendered.unmount();
    fetchSpy.mockRestore();
  });

  it("defaults the animations toggle on and persists changes to localStorage", async () => {
    // given: no stored preference
    const first = render(
      <App
        effects={effects}
        initialSource="valid"
        presentSnapshot={() => presentation}
      />,
    );
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));

    // then: the toggle defaults to on
    const toggle = screen.getByRole("checkbox", { name: "Animations" });
    expect(toggle).toBeChecked();

    // when: turning animations off
    fireEvent.click(toggle);

    // then: the preference persists
    expect(toggle).not.toBeChecked();
    expect(window.localStorage.getItem(ANIMATIONS_PREFERENCE_KEY)).toBe("false");

    // and: a fresh app reads the stored preference back
    first.unmount();
    render(
      <App
        effects={effects}
        initialSource="valid"
        presentSnapshot={() => presentation}
      />,
    );
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));
    expect(screen.getByRole("checkbox", { name: "Animations" })).not.toBeChecked();
  });

  it("pulses preset arcs, throbs the transition, then pulses the postset on fire", async () => {
    // given: a fireable transition with consume, read, inhibit, and produce arcs
    const fire = vi.fn(() => ({
      marking: "next",
      firing: "record",
      enabledTransitions: ["t"],
    }));
    const rendered = render(
      <App
        effects={{ ...effects, fire }}
        initialSource="valid"
        presentSnapshot={() => firingPresentation}
      />,
    );
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));
    fireEvent.focus(screen.getByRole("button", { name: "Transition T" }));
    const container = rendered.container;
    // and: the canvas has finished measuring nodes so arcs are mounted
    await waitFor(() =>
      expect(container.querySelector(".canvas-arc-consume")).not.toBeNull());
    vi.useFakeTimers();
    try {
      // when: firing the transition
      fireEvent.click(screen.getByRole("button", { name: "Fire selected transition" }));

      // then: incoming pulses travel the consume and read arcs only
      expect(container.querySelectorAll(".canvas-arc-pulse")).toHaveLength(2);
      expect(container.querySelector(".canvas-arc-pulse-consume")).not.toBeNull();
      expect(container.querySelector(".canvas-arc-pulse-read")).not.toBeNull();
      expect(container.querySelector(".canvas-arc-pulse-consume")).toHaveStyle({
        animationDuration: `${FIRING_ANIMATION_PHASES.incomingMs}ms`,
      });

      // when: the incoming phase elapses
      act(() => {
        vi.advanceTimersByTime(FIRING_ANIMATION_PHASES.incomingMs);
      });

      // then: the transition throbs and no pulses remain
      expect(container.querySelector('.canvas-node-transition[data-throb="true"]'))
        .not.toBeNull();
      expect(container.querySelectorAll(".canvas-arc-pulse")).toHaveLength(0);

      // when: the throb phase elapses
      act(() => {
        vi.advanceTimersByTime(FIRING_ANIMATION_PHASES.throbMs);
      });

      // then: an outgoing pulse travels the produce arc only
      expect(container.querySelector('[data-throb="true"]')).toBeNull();
      expect(container.querySelectorAll(".canvas-arc-pulse")).toHaveLength(1);
      expect(container.querySelector(".canvas-arc-pulse-produce")).not.toBeNull();

      // when: the outgoing phase elapses
      act(() => {
        vi.advanceTimersByTime(FIRING_ANIMATION_PHASES.outgoingMs);
      });

      // then: the animation ends
      expect(container.querySelectorAll(".canvas-arc-pulse")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds pre-fire transition colors until the throb phase reveals new enablement", async () => {
    // given: firing "t" disables it in the resulting marking
    const fire = vi.fn(() => ({
      marking: "next",
      firing: "record",
      enabledTransitions: [] as readonly string[],
    }));
    const rendered = render(
      <App
        effects={{ ...effects, fire }}
        initialSource="valid"
        presentSnapshot={(snapshot) => ({
          ...firingPresentation,
          transitions: firingPresentation.transitions.map((transition) => ({
            ...transition,
            enabled: snapshot.enabledTransitions.includes(transition.id),
          })),
          enabledTransitions: snapshot.enabledTransitions,
        })}
      />,
    );
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));
    fireEvent.focus(screen.getByRole("button", { name: "Transition T" }));
    const container = rendered.container;
    // and: the canvas has finished measuring nodes so arcs are mounted
    await waitFor(() =>
      expect(container.querySelector(".canvas-arc-consume")).not.toBeNull());
    vi.useFakeTimers();
    try {
      // when: firing the transition
      fireEvent.click(screen.getByRole("button", { name: "Fire selected transition" }));

      // then: the fire disabled the transition but its color still reads enabled
      expect(fire).toHaveBeenCalledOnce();
      const node = container.querySelector(".canvas-node-transition");
      expect(node).toHaveAttribute("data-enabled", "true");

      // when: the incoming phase elapses and the transition throbs
      act(() => {
        vi.advanceTimersByTime(FIRING_ANIMATION_PHASES.incomingMs);
      });

      // then: the color reveals the post-fire enablement
      expect(node).toHaveAttribute("data-throb", "true");
      expect(node).toHaveAttribute("data-enabled", "false");
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips the firing animation when animations are toggled off", async () => {
    // given: animations disabled via the stored preference
    window.localStorage.setItem(ANIMATIONS_PREFERENCE_KEY, "false");
    const fire = vi.fn(() => ({
      marking: "next",
      firing: "record",
      enabledTransitions: ["t"],
    }));
    const rendered = render(
      <App
        effects={{ ...effects, fire }}
        initialSource="valid"
        presentSnapshot={() => firingPresentation}
      />,
    );
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));
    fireEvent.focus(screen.getByRole("button", { name: "Transition T" }));

    // when: firing the transition
    fireEvent.click(screen.getByRole("button", { name: "Fire selected transition" }));

    // then: the fire completes without any pulse or throb
    expect(fire).toHaveBeenCalledOnce();
    expect(rendered.container.querySelector(".canvas-arc-pulse")).toBeNull();
    expect(rendered.container.querySelector('[data-throb="true"]')).toBeNull();
  });

  it("flushes the latest source revision before copying a share link", async () => {
    const writeText = vi.fn(async (_value: string) => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    window.history.replaceState(null, "", "/simulator?keep=yes");
    render(
      <App
        effects={effects}
        initialSource="valid"
        presentSnapshot={() => presentation}
      />,
    );
    await waitFor(() => expect(screen.getByRole("status"))
      .toHaveTextContent("Revision 0 is ready."));
    fireEvent.change(screen.getByRole("textbox", { name: "mock Monaco" }), {
      target: { value: "latest invalid source" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Copy link" }));

    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    const copied = new URL(writeText.mock.calls[0]?.[0] as string);
    expect(copied.search).toBe("?keep=yes");
    expect(loadInitialSharedSource(copied)).toBe("latest invalid source");
  });

});
