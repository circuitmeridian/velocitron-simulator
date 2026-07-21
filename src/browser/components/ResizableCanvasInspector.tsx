import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";

const MIN_INSPECTOR_PERCENT = 18;
const MAX_INSPECTOR_PERCENT = 55;
const INITIAL_INSPECTOR_PERCENT = 30;
const KEYBOARD_STEP_PERCENT = 2;

export interface CanvasInspectorStyle extends CSSProperties {
  readonly "--inspector-percent": string;
}

export interface ResizableCanvasInspectorProps {
  readonly canvas: ReactNode;
  readonly inspector: ReactNode;
  readonly onSizeChange?: (percent: number) => void;
}

export function ResizableCanvasInspector({
  canvas,
  inspector,
  onSizeChange,
}: ResizableCanvasInspectorProps) {
  const [inspectorPercent, setInspectorPercent] = useState(
    INITIAL_INSPECTOR_PERCENT,
  );
  const containerRef = useRef<HTMLDivElement | null>(null);
  const separatorRef = useRef<HTMLDivElement | null>(null);
  const activePointerRef = useRef<number | null>(null);

  const updatePercent = (nextPercent: number) => {
    const clamped = Math.min(
      MAX_INSPECTOR_PERCENT,
      Math.max(MIN_INSPECTOR_PERCENT, nextPercent),
    );
    const rounded = Math.round(clamped * 10) / 10;
    setInspectorPercent(rounded);
    onSizeChange?.(rounded);
  };

  const updatePercentFromPointer = (
    event: PointerEvent<HTMLDivElement>,
  ) => {
    if (activePointerRef.current !== event.pointerId) return;
    const bounds = containerRef.current?.getBoundingClientRect();
    if (bounds === undefined || bounds.height <= 0) return;
    updatePercent(((bounds.bottom - event.clientY) / bounds.height) * 100);
  };

  const finishPointerDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (activePointerRef.current !== event.pointerId) return;
    activePointerRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  useEffect(() => () => {
    const pointerId = activePointerRef.current;
    const separator = separatorRef.current;
    if (
      pointerId !== null &&
      separator !== null &&
      separator.hasPointerCapture(pointerId)
    ) {
      separator.releasePointerCapture(pointerId);
    }
    activePointerRef.current = null;
  }, []);

  const handleSeparatorKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    let nextPercent: number | null = null;
    if (event.key === "ArrowUp") {
      nextPercent = inspectorPercent + KEYBOARD_STEP_PERCENT;
    } else if (event.key === "ArrowDown") {
      nextPercent = inspectorPercent - KEYBOARD_STEP_PERCENT;
    } else if (event.key === "Home") {
      nextPercent = MIN_INSPECTOR_PERCENT;
    } else if (event.key === "End") {
      nextPercent = MAX_INSPECTOR_PERCENT;
    }
    if (nextPercent !== null) {
      event.preventDefault();
      updatePercent(nextPercent);
    }
  };

  const style: CanvasInspectorStyle = {
    "--inspector-percent": `${inspectorPercent}%`,
  };

  return (
    <div className="canvas-content" ref={containerRef} style={style}>
      <div
        aria-label="Read-only Petri net canvas"
        className="canvas-host"
        data-read-only="true"
        role="region"
      >
        {canvas}
      </div>
      <div
        aria-controls="canvas-inspector"
        aria-label="Resize lower inspector"
        aria-orientation="horizontal"
        aria-valuemax={MAX_INSPECTOR_PERCENT}
        aria-valuemin={MIN_INSPECTOR_PERCENT}
        aria-valuenow={inspectorPercent}
        className="canvas-inspector-separator"
        onKeyDown={handleSeparatorKeyDown}
        onLostPointerCapture={(event) => {
          if (activePointerRef.current === event.pointerId) {
            activePointerRef.current = null;
          }
        }}
        onPointerCancel={finishPointerDrag}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          activePointerRef.current = event.pointerId;
          event.currentTarget.setPointerCapture(event.pointerId);
          updatePercentFromPointer(event);
        }}
        onPointerMove={updatePercentFromPointer}
        onPointerUp={finishPointerDrag}
        ref={separatorRef}
        role="separator"
        tabIndex={0}
      />
      <div className="information-regions" id="canvas-inspector">
        {inspector}
      </div>
    </div>
  );
}
