import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";

const MIN_EDITOR_PERCENT = 22;
const MAX_EDITOR_PERCENT = 60;
const INITIAL_EDITOR_PERCENT = 34;
const KEYBOARD_STEP_PERCENT = 2;
const NARROW_MEDIA_QUERY = "(max-width: 760px)";

interface WorkspaceStyle extends CSSProperties {
  readonly "--editor-percent": string;
}

export interface ResizableWorkspaceProps {
  readonly editor: ReactNode;
  readonly canvas: ReactNode;
  readonly onSizeChange?: (percent: number) => void;
}

export function ResizableWorkspace({
  editor,
  canvas,
  onSizeChange,
}: ResizableWorkspaceProps) {
  const [editorPercent, setEditorPercent] = useState(INITIAL_EDITOR_PERCENT);
  const [editorCollapsed, setEditorCollapsed] = useState(false);
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const separatorRef = useRef<HTMLDivElement | null>(null);
  const activePointerRef = useRef<number | null>(null);
  const [narrow, setNarrow] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(NARROW_MEDIA_QUERY).matches
      : false,
  );

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return undefined;
    const media = window.matchMedia(NARROW_MEDIA_QUERY);
    const update = () => setNarrow(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  const updatePercent = (nextPercent: number) => {
    const clamped = Math.min(
      MAX_EDITOR_PERCENT,
      Math.max(MIN_EDITOR_PERCENT, nextPercent),
    );
    const rounded = Math.round(clamped * 10) / 10;
    setEditorPercent(rounded);
    setEditorCollapsed(false);
    onSizeChange?.(rounded);
  };

  const updatePercentFromPointer = (
    event: PointerEvent<HTMLDivElement>,
  ) => {
    if (activePointerRef.current !== event.pointerId) return;
    const bounds = workspaceRef.current?.getBoundingClientRect();
    if (bounds === undefined) return;
    const span = narrow ? bounds.height : bounds.width;
    if (span <= 0) return;
    const offset = narrow
      ? event.clientY - bounds.top
      : event.clientX - bounds.left;
    updatePercent((offset / span) * 100);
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
    const decreaseKey = narrow ? "ArrowUp" : "ArrowLeft";
    const increaseKey = narrow ? "ArrowDown" : "ArrowRight";
    let nextPercent: number | null = null;
    if (event.key === decreaseKey) {
      nextPercent = editorPercent - KEYBOARD_STEP_PERCENT;
    } else if (event.key === increaseKey) {
      nextPercent = editorPercent + KEYBOARD_STEP_PERCENT;
    } else if (event.key === "Home") {
      nextPercent = MIN_EDITOR_PERCENT;
    } else if (event.key === "End") {
      nextPercent = MAX_EDITOR_PERCENT;
    }
    if (nextPercent !== null) {
      event.preventDefault();
      updatePercent(nextPercent);
    }
  };

  const displayedPercent = editorCollapsed ? 0 : editorPercent;
  const orientation = narrow ? "horizontal" : "vertical";
  const style: WorkspaceStyle = {
    "--editor-percent": `${displayedPercent}%`,
  };

  return (
    <div
      className="workspace"
      data-collapsed={editorCollapsed}
      data-orientation={orientation}
      style={style}
      ref={workspaceRef}
    >
      <section
        aria-label="Source and diagnostics"
        className="source-panel"
        hidden={editorCollapsed}
        id="source-panel"
      >
        {editor}
      </section>
      <div className="workspace-divider">
        <button
          aria-controls="source-panel"
          aria-expanded={!editorCollapsed}
          className="collapse-button"
          onClick={() => {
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
            setEditorCollapsed((collapsed) => !collapsed);
          }}
          type="button"
        >
          {editorCollapsed ? "Show editor" : "Hide editor"}
        </button>
        {editorCollapsed ? null : (
          <div
            aria-controls="source-panel"
            aria-label="Resize source editor"
            aria-orientation={orientation}
            aria-valuemax={MAX_EDITOR_PERCENT}
            aria-valuemin={MIN_EDITOR_PERCENT}
            aria-valuenow={editorPercent}
            className="separator-handle"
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
            onKeyDown={handleSeparatorKeyDown}
            role="separator"
            tabIndex={0}
            ref={separatorRef}
          />
        )}
      </div>
      <section aria-label="Simulation canvas and information" className="canvas-panel">
        {canvas}
      </section>
    </div>
  );
}
