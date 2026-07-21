import "@testing-library/jest-dom/vitest";

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ResizableWorkspace } from "../../../src/browser/components/ResizableWorkspace.js";

function setNarrowViewport(matches: boolean) {
  const media = {
    matches,
    media: "(max-width: 760px)",
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(() => true),
  };
  window.matchMedia = vi.fn(() => media);
  return media;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ResizableWorkspace", () => {
  it("starts near one third, resizes by keyboard, and collapses accessibly", () => {
    setNarrowViewport(false);
    const onSizeChange = vi.fn();
    render(
      <ResizableWorkspace
        canvas={<div>canvas</div>}
        editor={<div>editor</div>}
        onSizeChange={onSizeChange}
      />,
    );

    const separator = screen.getByRole("separator", { name: "Resize source editor" });
    expect(separator).toHaveAttribute("aria-orientation", "vertical");
    expect(separator).toHaveAttribute("aria-valuenow", "34");
    fireEvent.keyDown(separator, { key: "ArrowRight" });
    expect(separator).toHaveAttribute("aria-valuenow", "36");
    expect(onSizeChange).toHaveBeenLastCalledWith(36);
    fireEvent.keyDown(separator, { key: "Home" });
    expect(separator).toHaveAttribute("aria-valuenow", "22");

    fireEvent.click(screen.getByRole("button", { name: "Hide editor" }));
    expect(screen.queryByText("editor")).not.toBeVisible();
    expect(screen.queryByRole("separator")).not.toBeInTheDocument();
    const show = screen.getByRole("button", { name: "Show editor" });
    expect(show).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(show);
    expect(screen.getByText("editor")).toBeVisible();
  });

  it("drags with pointer capture on desktop and clamps at sixty percent", () => {
    setNarrowViewport(false);
    const onSizeChange = vi.fn();
    render(
      <ResizableWorkspace
        canvas={<div>canvas</div>}
        editor={<div>editor</div>}
        onSizeChange={onSizeChange}
      />,
    );
    const separator = screen.getByRole("separator", {
      name: "Resize source editor",
    });
    const workspace = separator.closest(".workspace");
    expect(workspace).not.toBeNull();
    vi.spyOn(workspace as HTMLElement, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      right: 1_000,
      bottom: 800,
      left: 0,
      width: 1_000,
      height: 800,
      toJSON: () => ({}),
    });
    let capturedPointer: number | null = null;
    Object.assign(separator, {
      setPointerCapture: vi.fn((pointerId: number) => {
        capturedPointer = pointerId;
      }),
      hasPointerCapture: vi.fn(
        (pointerId: number) => capturedPointer === pointerId,
      ),
      releasePointerCapture: vi.fn(() => {
        capturedPointer = null;
      }),
    });

    fireEvent.pointerDown(separator, {
      button: 0,
      clientX: 340,
      pointerId: 7,
    });
    fireEvent.pointerMove(separator, { clientX: 800, pointerId: 7 });
    expect(separator).toHaveAttribute("aria-valuenow", "60");
    expect(onSizeChange).toHaveBeenLastCalledWith(60);
    fireEvent.pointerUp(separator, { pointerId: 7 });
    fireEvent.pointerMove(separator, { clientX: 220, pointerId: 7 });
    expect(separator).toHaveAttribute("aria-valuenow", "60");
  });

  it("uses a horizontal separator and vertical arrow keys on narrow viewports", () => {
    setNarrowViewport(true);
    render(
      <ResizableWorkspace
        canvas={<div>canvas</div>}
        editor={<div>editor</div>}
      />,
    );
    const separator = screen.getByRole("separator", { name: "Resize source editor" });
    expect(separator).toHaveAttribute("aria-orientation", "horizontal");
    fireEvent.keyDown(separator, { key: "ArrowDown" });
    expect(separator).toHaveAttribute("aria-valuenow", "36");
  });

  it("measures narrow pointer drags vertically and cancels cleanly", () => {
    setNarrowViewport(true);
    render(
      <ResizableWorkspace
        canvas={<div>canvas</div>}
        editor={<div>editor</div>}
      />,
    );
    const separator = screen.getByRole("separator", {
      name: "Resize source editor",
    });
    const workspace = separator.closest(".workspace");
    vi.spyOn(workspace as HTMLElement, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      top: 100,
      right: 375,
      bottom: 1_100,
      left: 0,
      width: 375,
      height: 1_000,
      toJSON: () => ({}),
    });
    let capturedPointer: number | null = null;
    Object.assign(separator, {
      setPointerCapture(pointerId: number) {
        capturedPointer = pointerId;
      },
      hasPointerCapture(pointerId: number) {
        return capturedPointer === pointerId;
      },
      releasePointerCapture() {
        capturedPointer = null;
      },
    });

    fireEvent.pointerDown(separator, {
      button: 0,
      clientY: 440,
      pointerId: 11,
    });
    fireEvent.pointerMove(separator, { clientY: 150, pointerId: 11 });
    expect(separator).toHaveAttribute("aria-valuenow", "22");
    fireEvent.pointerCancel(separator, { pointerId: 11 });
    fireEvent.pointerMove(separator, { clientY: 700, pointerId: 11 });
    expect(separator).toHaveAttribute("aria-valuenow", "22");
  });
});
