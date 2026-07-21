import "@testing-library/jest-dom/vitest";

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ResizableCanvasInspector } from "../../../src/browser/components/ResizableCanvasInspector.js";

function installPointerCapture(separator: HTMLElement) {
  let capturedPointer: number | null = null;
  const releasePointerCapture = vi.fn(() => {
    capturedPointer = null;
  });
  Object.assign(separator, {
    setPointerCapture(pointerId: number) {
      capturedPointer = pointerId;
    },
    hasPointerCapture(pointerId: number) {
      return capturedPointer === pointerId;
    },
    releasePointerCapture,
  });
  return releasePointerCapture;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ResizableCanvasInspector", () => {
  it("starts at thirty percent and supports every keyboard size control", () => {
    const onSizeChange = vi.fn();
    render(
      <ResizableCanvasInspector
        canvas={<div>canvas</div>}
        inspector={<div>inspector</div>}
        onSizeChange={onSizeChange}
      />,
    );

    const separator = screen.getByRole("separator", {
      name: "Resize lower inspector",
    });
    const container = separator.closest(".canvas-content");
    expect(separator).toHaveAttribute("aria-controls", "canvas-inspector");
    expect(separator).toHaveAttribute("aria-orientation", "horizontal");
    expect(separator).toHaveAttribute("aria-valuemin", "18");
    expect(separator).toHaveAttribute("aria-valuemax", "55");
    expect(separator).toHaveAttribute("aria-valuenow", "30");
    expect(container).toHaveStyle({ "--inspector-percent": "30%" });
    const canvasRegion = screen.getByRole("region", {
      name: "Read-only Petri net canvas",
    });
    expect(canvasRegion).toHaveClass("canvas-host");
    expect(canvasRegion).toHaveAttribute("data-read-only", "true");
    const inspector = screen.getByText("inspector").closest(".information-regions");
    expect(inspector).toHaveAttribute("id", "canvas-inspector");

    fireEvent.keyDown(separator, { key: "ArrowUp" });
    expect(separator).toHaveAttribute("aria-valuenow", "32");
    fireEvent.keyDown(separator, { key: "ArrowDown" });
    expect(separator).toHaveAttribute("aria-valuenow", "30");
    fireEvent.keyDown(separator, { key: "Home" });
    expect(separator).toHaveAttribute("aria-valuenow", "18");
    fireEvent.keyDown(separator, { key: "End" });
    expect(separator).toHaveAttribute("aria-valuenow", "55");
    expect(onSizeChange.mock.calls.map(([percent]) => percent)).toEqual([
      32,
      30,
      18,
      55,
    ]);
  });

  it("measures pointer drags upward from the bottom and clamps both limits", () => {
    const onSizeChange = vi.fn();
    render(
      <ResizableCanvasInspector
        canvas={<div>canvas</div>}
        inspector={<div>inspector</div>}
        onSizeChange={onSizeChange}
      />,
    );
    const separator = screen.getByRole("separator", {
      name: "Resize lower inspector",
    });
    const container = separator.closest(".canvas-content");
    expect(container).not.toBeNull();
    vi.spyOn(container as HTMLElement, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 100,
      top: 100,
      right: 800,
      bottom: 1_100,
      left: 0,
      width: 800,
      height: 1_000,
      toJSON: () => ({}),
    });
    installPointerCapture(separator);

    fireEvent.pointerDown(separator, {
      button: 0,
      clientY: 800,
      pointerId: 7,
    });
    expect(separator).toHaveAttribute("aria-valuenow", "30");
    fireEvent.pointerMove(separator, { clientY: 400, pointerId: 7 });
    expect(separator).toHaveAttribute("aria-valuenow", "55");
    fireEvent.pointerMove(separator, { clientY: 1_050, pointerId: 7 });
    expect(separator).toHaveAttribute("aria-valuenow", "18");
    expect(onSizeChange).toHaveBeenLastCalledWith(18);

    fireEvent.pointerUp(separator, { pointerId: 7 });
    fireEvent.pointerMove(separator, { clientY: 600, pointerId: 7 });
    expect(separator).toHaveAttribute("aria-valuenow", "18");
  });

  it("releases pointer capture on cancellation and ignores later movement", () => {
    render(
      <ResizableCanvasInspector
        canvas={<div>canvas</div>}
        inspector={<div>inspector</div>}
      />,
    );
    const separator = screen.getByRole("separator", {
      name: "Resize lower inspector",
    });
    const container = separator.closest(".canvas-content");
    vi.spyOn(container as HTMLElement, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 100,
      top: 100,
      right: 800,
      bottom: 1_100,
      left: 0,
      width: 800,
      height: 1_000,
      toJSON: () => ({}),
    });
    const releasePointerCapture = installPointerCapture(separator);

    fireEvent.pointerDown(separator, {
      button: 0,
      clientY: 600,
      pointerId: 11,
    });
    expect(separator).toHaveAttribute("aria-valuenow", "50");
    fireEvent.pointerCancel(separator, { pointerId: 11 });
    expect(releasePointerCapture).toHaveBeenCalledWith(11);
    fireEvent.pointerMove(separator, { clientY: 1_000, pointerId: 11 });
    expect(separator).toHaveAttribute("aria-valuenow", "50");
  });

  it("keeps its size when canvas and inspector content rerender", () => {
    const { rerender } = render(
      <ResizableCanvasInspector
        canvas={<div>first canvas</div>}
        inspector={<div>first inspector</div>}
      />,
    );
    const separator = screen.getByRole("separator", {
      name: "Resize lower inspector",
    });
    fireEvent.keyDown(separator, { key: "ArrowUp" });
    expect(separator).toHaveAttribute("aria-valuenow", "32");

    rerender(
      <ResizableCanvasInspector
        canvas={<div>second canvas with more content</div>}
        inspector={<div>second inspector with more content</div>}
      />,
    );

    expect(screen.getByText("second canvas with more content")).toBeInTheDocument();
    expect(
      screen.getByText("second inspector with more content"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("separator", { name: "Resize lower inspector" }),
    ).toHaveAttribute("aria-valuenow", "32");
  });
});
