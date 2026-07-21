import "@xyflow/react/dist/style.css";

import {
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  Handle,
  MarkerType,
  NodeToolbar,
  Position,
  ReactFlow,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
  type Viewport,
} from "@xyflow/react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import type {
  CanvasViewport,
  CommittedSimulation,
  DetailsTarget,
} from "../state/types.js";
import { ResizableCanvasInspector } from "./ResizableCanvasInspector.js";

export interface LayoutPoint {
  readonly x: number;
  readonly y: number;
}

export interface SemanticDetail {
  readonly id: string;
  readonly label: string;
  readonly description: string;
}

export interface CanvasNodeDetail extends SemanticDetail {
  readonly center: LayoutPoint;
  readonly size: {
    readonly width: number;
    readonly height: number;
  };
}

export interface PlaceDetail extends CanvasNodeDetail {
  readonly accepts: readonly string[];
  readonly tokenCount: number;
  readonly tokens: readonly unknown[];
}

export interface TransitionDetail extends CanvasNodeDetail {
  readonly handler?: string;
  readonly enabled: boolean;
}

export type ArcMode = "consume" | "read" | "inhibit" | "produce";

export type ArcPredicate =
  | Readonly<{ cel: string; handler?: never }>
  | Readonly<{ handler: string; cel?: never }>;

export interface ArcEndpoint {
  readonly kind: "place" | "transition";
  readonly id: string;
}

export interface ArcDetail extends SemanticDetail {
  readonly source: ArcEndpoint;
  readonly target: ArcEndpoint;
  readonly mode: ArcMode;
  readonly type: string;
  readonly weight: number;
  readonly predicate?: ArcPredicate;
  readonly points: readonly LayoutPoint[];
}

export interface MarkingDetail {
  readonly place: string;
  readonly summary: string;
  readonly tokenCount: number;
  readonly tokens: readonly unknown[];
}

export interface CanvasPresentation {
  readonly canvas: {
    readonly width: number;
    readonly height: number;
  };
  readonly places: readonly PlaceDetail[];
  readonly transitions: readonly TransitionDetail[];
  readonly arcs: readonly ArcDetail[];
  readonly marking: readonly MarkingDetail[];
  readonly enabledTransitions: readonly string[];
}

/**
 * One completed fire to animate; a fresh `seq` restarts the phase cycle.
 * `priorEnabled` is the displayed-enabled transition set captured before the
 * fire: nodes keep that coloring through the incoming phase so enablement
 * changes become visible only when the transition throbs.
 */
export interface FiringAnimation {
  readonly seq: number;
  readonly transitionId: string;
  readonly priorEnabled: readonly string[];
}

export const FIRING_ANIMATION_PHASES = Object.freeze({
  incomingMs: 320,
  throbMs: 260,
  outgoingMs: 320,
});

type FiringPhase = "incoming" | "throb" | "outgoing";

interface FiringPhaseState {
  readonly seq: number;
  readonly transitionId: string;
  readonly priorEnabled: readonly string[];
  readonly phase: FiringPhase;
}

interface ArcPulse {
  readonly seq: number;
  readonly durationMs: number;
}

/**
 * Delivered via context rather than node/edge `data` so the node and edge
 * arrays keep their identity across animation phases — rebuilding them makes
 * React Flow re-adopt the elements and drop measured internals mid-animation.
 */
const FiringPhaseContext = createContext<FiringPhaseState | null>(null);

export interface CanvasPanelProps<Net, Geometry, Marking, FiringRecord> {
  readonly retained: CommittedSimulation<Net, Geometry, Marking, FiringRecord> | null;
  readonly currentRevision: number;
  readonly presentation: CanvasPresentation | null;
  readonly canFireTransitions: boolean;
  readonly firingAnimation: FiringAnimation | null;
  readonly historyEnabled: boolean;
  readonly viewport: CanvasViewport;
  readonly onFireTransition: (transitionId: string) => void;
  readonly onHistorySelect: (cursor: number) => void;
  readonly onTarget: (target: DetailsTarget | null) => void;
  readonly onViewportChange: (viewport: CanvasViewport) => void;
}

interface CanvasNodeBaseData extends Record<string, unknown> {
  readonly semanticId: string;
  readonly label: string;
  readonly onTarget: (target: DetailsTarget) => void;
}

interface CanvasPlaceNodeData extends CanvasNodeBaseData {
  readonly kind: "place";
  readonly description: string;
  readonly toolbarAlign: "start" | "end";
  readonly accepts: readonly string[];
  readonly tokenCount: number;
  readonly tokens: readonly unknown[];
}

interface CanvasTransitionNodeData extends CanvasNodeBaseData {
  readonly kind: "transition";
  readonly handler?: string;
  readonly enabled: boolean;
  readonly fireable: boolean;
  readonly onFireTransition: (transitionId: string) => void;
}

type CanvasNodeData = CanvasPlaceNodeData | CanvasTransitionNodeData;

interface CanvasArcData extends Record<string, unknown> {
  readonly detail: ArcDetail;
  readonly points: readonly LayoutPoint[];
  readonly onTarget: (target: DetailsTarget) => void;
}

function flowNodeId(kind: "place" | "transition", semanticId: string): string {
  return `${kind}:${semanticId}`;
}

/**
 * The exact color string "token" is the generic-token convention for
 * classical/uncolored nets; presentation omits the label while weights,
 * modes, predicates, and token counts stay visible (spec/net-schema.md,
 * "Tokens and marking").
 */
const GENERIC_TOKEN_TYPE = "token";

function hasDataPayload(token: unknown): boolean {
  if (typeof token !== "object" || token === null || !("data" in token)) {
    return true;
  }
  const payload = token.data;
  return !(
    typeof payload === "object"
    && payload !== null
    && !Array.isArray(payload)
    && Object.keys(payload).length === 0
  );
}

function CanvasPlaceNode({ data }: { readonly data: CanvasPlaceNodeData }) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const tooltipId = useId();
  const target: DetailsTarget = { kind: "place", id: data.semanticId };
  const accessibleLabel =
    `Place ${data.label}, ${data.tokenCount} token${data.tokenCount === 1 ? "" : "s"}`;
  const tooltipVisible = hovered || focused;
  const tokenDetails = useMemo(() => {
    const tokens = data.tokens.filter(hasDataPayload);
    return tokens.length === 0
      ? null
      : { count: tokens.length, json: displayJson(tokens) };
  }, [data.tokens]);
  const acceptedColors = data.accepts.filter((color) => color !== GENERIC_TOKEN_TYPE);
  return (
    <div className="canvas-node canvas-node-place">
      <NodeToolbar
        align={data.toolbarAlign}
        className="canvas-node-toolbar"
        id={tooltipId}
        isVisible={tooltipVisible}
        offset={8}
        position={Position.Right}
        role="tooltip"
      >
        <div className="canvas-node-tooltip">
          <strong>place: {data.semanticId}</strong>
          <p>{data.description}</p>
          {tokenDetails === null ? null : (
            <>
              <p>
                {tokenDetails.count} token{tokenDetails.count === 1 ? "" : "s"} with data
              </p>
              <pre aria-label={`Token JSON for ${data.label}`}>
                {tokenDetails.json}
              </pre>
            </>
          )}
        </div>
      </NodeToolbar>
      <Handle
        className="canvas-node-handle"
        isConnectable={false}
        position={Position.Left}
        type="target"
      />
      <button
        aria-describedby={tooltipId}
        aria-label={accessibleLabel}
        className="canvas-node-action nodrag nopan"
        onBlur={() => setFocused(false)}
        onClick={() => data.onTarget(target)}
        onFocus={() => {
          setFocused(true);
          data.onTarget(target);
        }}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          data.onTarget(target);
        }}
        type="button"
      >
        <span className="canvas-node-label">{data.label}</span>
        {acceptedColors.length === 0 ? null : (
          <span className="canvas-node-annotation">
            ⟨{acceptedColors.join(", ")}⟩
          </span>
        )}
        {data.tokenCount === 0 ? null : (
          <span className="canvas-token-count" aria-hidden="true">
            {data.tokenCount}
          </span>
        )}
      </button>
      <Handle
        className="canvas-node-handle"
        isConnectable={false}
        position={Position.Right}
        type="source"
      />
    </div>
  );
}

function CanvasTransitionNode({
  data,
}: {
  readonly data: CanvasTransitionNodeData;
}) {
  const firingPhase = useContext(FiringPhaseContext);
  const throb = firingPhase?.phase === "throb" &&
    firingPhase.transitionId === data.semanticId;
  // Colors hold the pre-fire enablement until the transition throbs.
  const displayEnabled = firingPhase?.phase === "incoming"
    ? firingPhase.priorEnabled.includes(data.semanticId)
    : data.enabled;
  const target: DetailsTarget = { kind: "transition", id: data.semanticId };
  const transitionState = data.enabled ? "enabled" : "disabled";
  const accessibleLabel =
    `Transition ${data.label}, ${transitionState}${data.fireable ? ". Activate to fire" : ""}`;
  return (
    <div
      className="canvas-node canvas-node-transition"
      data-enabled={displayEnabled}
      data-throb={throb}
    >
      <Handle
        className="canvas-node-handle"
        isConnectable={false}
        position={Position.Left}
        type="target"
      />
      <button
        aria-disabled={!data.fireable}
        aria-label={accessibleLabel}
        className="canvas-node-action nodrag nopan"
        onClick={(event) => {
          data.onTarget(target);
          if (event.detail === 0 && data.fireable) {
            data.onFireTransition(data.semanticId);
          }
        }}
        onFocus={() => data.onTarget(target)}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          data.onTarget(target);
          if (data.fireable) {
            data.onFireTransition(data.semanticId);
          }
        }}
        type="button"
      >
        <span className="canvas-node-label">{data.label}</span>
        {data.handler === undefined ? null : (
          <span className="canvas-node-annotation">{data.handler}()</span>
        )}
      </button>
      <Handle
        className="canvas-node-handle"
        isConnectable={false}
        position={Position.Right}
        type="source"
      />
    </div>
  );
}

function CanvasNode({ data }: NodeProps<Node<CanvasNodeData>>) {
  return data.kind === "place"
    ? <CanvasPlaceNode data={data} />
    : <CanvasTransitionNode data={data} />;
}

function polylinePath(points: readonly LayoutPoint[]): string {
  return points.map((point, index) =>
    `${index === 0 ? "M" : "L"} ${point.x} ${point.y}`
  ).join(" ");
}

function arcLabelPosition(points: readonly LayoutPoint[]): LayoutPoint {
  const middle = Math.max(0, Math.floor((points.length - 1) / 2));
  const from = points[middle] ?? { x: 0, y: 0 };
  const to = points[middle + 1] ?? from;
  return { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
}

function boundaryPoint(
  node: CanvasNodeDetail,
  kind: ArcEndpoint["kind"],
  toward: LayoutPoint,
): LayoutPoint {
  const deltaX = toward.x - node.center.x;
  const deltaY = toward.y - node.center.y;
  if (deltaX === 0 && deltaY === 0) return node.center;
  const radiusX = node.size.width / 2;
  const radiusY = node.size.height / 2;
  const scale = kind === "place"
    ? 1 / Math.sqrt(
        (deltaX * deltaX) / (radiusX * radiusX) +
        (deltaY * deltaY) / (radiusY * radiusY),
      )
    : Math.min(
        deltaX === 0 ? Number.POSITIVE_INFINITY : radiusX / Math.abs(deltaX),
        deltaY === 0 ? Number.POSITIVE_INFINITY : radiusY / Math.abs(deltaY),
      );
  return {
    x: node.center.x + deltaX * scale,
    y: node.center.y + deltaY * scale,
  };
}

function clippedArcPoints(
  arc: ArcDetail,
  source: CanvasNodeDetail | undefined,
  target: CanvasNodeDetail | undefined,
): readonly LayoutPoint[] {
  if (source === undefined || target === undefined || arc.points.length < 2) {
    return arc.points;
  }
  const sourceToward = arc.points.find((point, index) =>
    index > 0 && (point.x !== source.center.x || point.y !== source.center.y)
  ) ?? target.center;
  const targetToward = [...arc.points].reverse().find((point, index) =>
    index > 0 && (point.x !== target.center.x || point.y !== target.center.y)
  ) ?? source.center;
  return [
    boundaryPoint(source, arc.source.kind, sourceToward),
    ...arc.points.slice(1, -1),
    boundaryPoint(target, arc.target.kind, targetToward),
  ];
}

function displayJson(value: unknown): string {
  const ancestors: object[] = [];
  try {
    return JSON.stringify(value, function (this: unknown, _key, item: unknown) {
      if (typeof item === "bigint") return `${item}n`;
      if (typeof item !== "object" || item === null) return item;
      while (
        ancestors.length > 0 &&
        ancestors.at(-1) !== this
      ) {
        ancestors.pop();
      }
      if (ancestors.includes(item)) return "[Circular]";
      ancestors.push(item);
      return item;
    }, 2) ?? "[No JSON representation]";
  } catch {
    return "[Unserializable token data]";
  }
}

function arcInscription(detail: ArcDetail): string {
  const parts = detail.type === GENERIC_TOKEN_TYPE ? [] : [detail.type];
  if (detail.weight !== 1) parts.push(`× ${detail.weight}`);
  switch (detail.mode) {
    case "read":
      return ["read", ...parts].join(" ");
    case "inhibit":
      return ["no", ...parts].join(" ");
    case "consume":
    case "produce":
      return parts.join(" ");
  }
}

function arcPredicateText(predicate: ArcPredicate | undefined): string | null {
  if (predicate === undefined) return null;
  return predicate.cel ?? `${predicate.handler}()`;
}

/**
 * Pulses travel token flow: preset consume/read arcs during the incoming
 * phase, produce arcs during the outgoing phase. Inhibit arcs enable by
 * absence, so nothing flows along them.
 */
function arcPulse(
  arc: ArcDetail,
  phase: FiringPhaseState | null,
): ArcPulse | null {
  if (phase === null) return null;
  if (
    phase.phase === "incoming" &&
    (arc.mode === "consume" || arc.mode === "read") &&
    arc.target.kind === "transition" &&
    arc.target.id === phase.transitionId
  ) {
    return { seq: phase.seq, durationMs: FIRING_ANIMATION_PHASES.incomingMs };
  }
  if (
    phase.phase === "outgoing" &&
    arc.mode === "produce" &&
    arc.source.kind === "transition" &&
    arc.source.id === phase.transitionId
  ) {
    return { seq: phase.seq, durationMs: FIRING_ANIMATION_PHASES.outgoingMs };
  }
  return null;
}

function CanvasArc({
  id,
  data,
  markerEnd,
}: EdgeProps<Edge<CanvasArcData>>) {
  const firingPhase = useContext(FiringPhaseContext);
  if (data === undefined) return null;
  const { detail, points } = data;
  const pulse = arcPulse(detail, firingPhase);
  const target: DetailsTarget = { kind: "arc", id: detail.id };
  const labelPosition = arcLabelPosition(points);
  const inscription = arcInscription(detail);
  const predicateText = arcPredicateText(detail.predicate);
  const finalPoint = points.at(-1);
  return (
    <>
      <BaseEdge
        className={`canvas-arc canvas-arc-${detail.mode}`}
        id={id}
        markerEnd={markerEnd}
        path={polylinePath(points)}
      />
      {pulse === null ? null : (
        <circle
          aria-hidden="true"
          className={`canvas-arc-pulse canvas-arc-pulse-${detail.mode}`}
          key={`pulse:${pulse.seq}`}
          r={5}
          style={{
            animationDuration: `${pulse.durationMs}ms`,
            offsetPath: `path("${polylinePath(points)}")`,
          }}
        />
      )}
      {detail.mode === "inhibit" && finalPoint !== undefined ? (
        <circle
          aria-hidden="true"
          className="canvas-inhibit-decoration"
          cx={finalPoint.x}
          cy={finalPoint.y}
          r={6}
        />
      ) : null}
      {inscription === "" && predicateText === null ? null : (
        <EdgeLabelRenderer>
          <button
            aria-label={`${detail.mode} arc ${detail.label}: ${detail.description}`}
            className={`arc-mode-label arc-mode-${detail.mode} nodrag nopan`}
            onClick={() => data.onTarget(target)}
            onFocus={() => data.onTarget(target)}
            style={{
              left: labelPosition.x,
              top: labelPosition.y,
              transform: "translate(-50%, -50%)",
            }}
            type="button"
          >
            {inscription === "" ? null : (
              <span className="arc-inscription-type">{inscription}</span>
            )}
            {predicateText === null ? null : (
              <span className="arc-inscription-predicate">{predicateText}</span>
            )}
          </button>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

function CanvasExtent() {
  return null;
}

const nodeTypes = { semantic: CanvasNode, extent: CanvasExtent };
const edgeTypes = { semantic: CanvasArc };

function SemanticList({
  heading,
  items,
  kind,
  onTarget,
}: {
  readonly heading: string;
  readonly items: readonly SemanticDetail[];
  readonly kind: DetailsTarget["kind"];
  readonly onTarget: (target: DetailsTarget) => void;
}) {
  return (
    <section>
      <h3>{heading}</h3>
      {items.length === 0 ? (
        <p className="empty-copy">None.</p>
      ) : (
        <ul className="semantic-list">
          {items.map((item) => (
            <li key={item.id}>
              <button
                className="detail-target"
                onFocus={() => onTarget({ kind, id: item.id })}
                onClick={() => onTarget({ kind, id: item.id })}
                type="button"
              >
                {item.label}
              </button>
              <span>{item.description}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function CanvasPanel<Net, Geometry, Marking, FiringRecord>({
  retained,
  currentRevision,
  presentation,
  canFireTransitions,
  firingAnimation,
  historyEnabled,
  viewport,
  onFireTransition,
  onHistorySelect,
  onTarget,
  onViewportChange,
}: CanvasPanelProps<Net, Geometry, Marking, FiringRecord>) {
  const [firingPhase, setFiringPhase] = useState<FiringPhaseState | null>(null);
  useEffect(() => {
    if (firingAnimation === null) {
      setFiringPhase(null);
      return;
    }
    const { seq, transitionId, priorEnabled } = firingAnimation;
    const { incomingMs, throbMs, outgoingMs } = FIRING_ANIMATION_PHASES;
    setFiringPhase({ seq, transitionId, priorEnabled, phase: "incoming" });
    const timers = [
      window.setTimeout(
        () => setFiringPhase({ seq, transitionId, priorEnabled, phase: "throb" }),
        incomingMs,
      ),
      window.setTimeout(
        () => setFiringPhase({ seq, transitionId, priorEnabled, phase: "outgoing" }),
        incomingMs + throbMs,
      ),
      window.setTimeout(
        () => setFiringPhase(null),
        incomingMs + throbMs + outgoingMs,
      ),
    ];
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [firingAnimation]);
  const stale = retained !== null && retained.revision !== currentRevision;
  const revisionScope = retained === null
    ? null
    : stale
      ? `Retained content from last valid revision ${retained.revision}.`
      : `Resolved content from current revision ${retained.revision}.`;
  const [localViewport, setLocalViewport] = useState<Viewport>(viewport);
  useEffect(() => {
    setLocalViewport(viewport);
  }, [viewport.x, viewport.y, viewport.zoom]);
  const callbackRef = useRef({ onFireTransition, onTarget });
  callbackRef.current = { onFireTransition, onTarget };
  const fireTransition = useCallback(
    (transitionId: string) => callbackRef.current.onFireTransition(transitionId),
    [],
  );
  const targetElement = useCallback(
    (target: DetailsTarget) => callbackRef.current.onTarget(target),
    [],
  );

  const nodes = useMemo<Node<CanvasNodeData>[]>(() => {
    if (presentation === null) return [];
    const enabledTransitions = new Set(presentation.enabledTransitions);
    const places = presentation.places.map((place): Node<CanvasNodeData> => ({
      id: flowNodeId("place", place.id),
      type: "semantic",
      position: {
        x: place.center.x - place.size.width / 2,
        y: place.center.y - place.size.height / 2,
      },
      style: { width: place.size.width, height: place.size.height },
      data: {
        kind: "place",
        semanticId: place.id,
        label: place.label,
        description: place.description,
        toolbarAlign: place.center.y <= presentation.canvas.height / 2
          ? "start"
          : "end",
        accepts: place.accepts,
        tokenCount: place.tokenCount,
        tokens: place.tokens,
        onTarget: targetElement,
      },
    }));
    const transitions = presentation.transitions.map((transition): Node<CanvasNodeData> => {
      const enabled = transition.enabled && enabledTransitions.has(transition.id);
      return {
        id: flowNodeId("transition", transition.id),
        type: "semantic",
        position: {
          x: transition.center.x - transition.size.width / 2,
          y: transition.center.y - transition.size.height / 2,
        },
        style: { width: transition.size.width, height: transition.size.height },
        data: {
          kind: "transition",
          semanticId: transition.id,
          label: transition.label,
          handler: transition.handler,
          enabled,
          fireable: canFireTransitions && enabled,
          onFireTransition: fireTransition,
          onTarget: targetElement,
        },
      };
    });
    const extentData: CanvasNodeData = {
      kind: "place",
      semanticId: "",
      label: "",
      description: "",
      toolbarAlign: "start",
      accepts: [],
      tokenCount: 0,
      tokens: [],
      onTarget: targetElement,
    };
    const extents: Node<CanvasNodeData>[] = [
      {
        id: "canvas-extent:min",
        type: "extent",
        position: { x: 0, y: 0 },
        style: { width: 1, height: 1, opacity: 0, pointerEvents: "none" },
        width: 1,
        height: 1,
        initialWidth: 1,
        initialHeight: 1,
        data: extentData,
      },
      {
        id: "canvas-extent:max",
        type: "extent",
        position: {
          x: Math.max(0, presentation.canvas.width - 1),
          y: Math.max(0, presentation.canvas.height - 1),
        },
        style: { width: 1, height: 1, opacity: 0, pointerEvents: "none" },
        width: 1,
        height: 1,
        initialWidth: 1,
        initialHeight: 1,
        data: extentData,
      },
    ];
    return [...places, ...transitions, ...extents];
  }, [canFireTransitions, fireTransition, presentation, targetElement]);

  const edges = useMemo<Edge<CanvasArcData>[]>(() => {
    if (presentation === null) return [];
    const nodeById = new Map<string, CanvasNodeDetail>([
      ...presentation.places.map((place) => [flowNodeId("place", place.id), place] as const),
      ...presentation.transitions.map((transition) =>
        [flowNodeId("transition", transition.id), transition] as const
      ),
    ]);
    return presentation.arcs.map((arc): Edge<CanvasArcData> => {
      const markerColor = arc.mode === "read"
        ? "var(--color-arc-read)"
        : arc.mode === "produce"
          ? "var(--color-arc-produce)"
          : "var(--color-arc)";
      return {
        id: arc.id,
        type: "semantic",
        source: flowNodeId(arc.source.kind, arc.source.id),
        target: flowNodeId(arc.target.kind, arc.target.id),
        markerEnd: arc.mode === "inhibit"
          ? undefined
          : {
              color: markerColor,
              type: arc.mode === "read" ? MarkerType.Arrow : MarkerType.ArrowClosed,
            },
        data: {
          detail: arc,
          points: clippedArcPoints(
            arc,
            nodeById.get(flowNodeId(arc.source.kind, arc.source.id)),
            nodeById.get(flowNodeId(arc.target.kind, arc.target.id)),
          ),
          onTarget: targetElement,
        },
        selectable: false,
        focusable: false,
      };
    });
  }, [presentation, targetElement]);


  return (
    <ResizableCanvasInspector
      canvas={(
        <>
        {retained === null || presentation === null ? (
          <p className="canvas-empty">No resolved net to display.</p>
        ) : (
          <FiringPhaseContext.Provider value={firingPhase}>
            <ReactFlow
              aria-label="Petri net diagram"
              edges={edges}
              edgeTypes={edgeTypes}
              deleteKeyCode={null}
              elementsSelectable={false}
              fitView
              fitViewOptions={{ includeHiddenNodes: true }}
              key={`${retained.revision}:${retained.selectedView ?? "automatic"}`}
              maxZoom={2}
              minZoom={0.1}
              nodes={nodes}
              nodesConnectable={false}
              nodesDraggable={false}
              nodeTypes={nodeTypes}
              nodesFocusable={false}
              onNodeClick={(_, node) => {
                targetElement({
                  kind: node.data.kind,
                  id: node.data.semanticId,
                });
              }}
              onMoveEnd={(_, nextViewport) => onViewportChange(nextViewport)}
              onViewportChange={setLocalViewport}
              panActivationKeyCode={null}
              panOnDrag
              preventScrolling
              proOptions={{ hideAttribution: true }}
              viewport={localViewport}
              zoomOnDoubleClick={false}
            >
              <Controls showInteractive={false} />
            </ReactFlow>
            <p aria-live="polite" className="canvas-revision-banner">
              {stale
                ? `Last valid revision ${retained.revision}`
                : `Current revision ${retained.revision}`}
            </p>
          </FiringPhaseContext.Provider>
        )}
        </>
      )}
      inspector={(
        <>
        <section
          aria-describedby="warnings-revision-scope"
          aria-labelledby="warnings-heading"
          className="information-region warning-region"
        >
          <h2 id="warnings-heading">Warnings</h2>
          <p className="retained-revision-label" id="warnings-revision-scope">
            {revisionScope ?? "No resolved revision."}
          </p>
          {retained === null || retained.warnings.length === 0 ? (
            <p className="empty-copy">No structural simulation assumptions.</p>
          ) : (
            <ul>
              {retained.warnings.map((warning) => (
                <li key={`${warning.kind}:${warning.message}`}>{warning.message}</li>
              ))}
            </ul>
          )}
        </section>

        <section
          aria-describedby="details-revision-scope"
          aria-labelledby="details-heading"
          className="information-region details-region"
        >
          <h2 id="details-heading">Details</h2>
          <p className="retained-revision-label" id="details-revision-scope">
            {revisionScope ?? "No resolved revision."}
          </p>
          {presentation === null ? (
            <p className="empty-copy">No installed net details.</p>
          ) : (
            <div className="semantic-details">
              <SemanticList
                heading="Places"
                items={presentation.places}
                kind="place"
                onTarget={onTarget}
              />
              <SemanticList
                heading="Transitions"
                items={presentation.transitions}
                kind="transition"
                onTarget={onTarget}
              />
              <SemanticList
                heading="Arcs"
                items={presentation.arcs}
                kind="arc"
                onTarget={onTarget}
              />
              <section>
                <h3>
                  {stale
                    ? `Marking at last valid revision ${retained?.revision}`
                    : "Current marking"}
                </h3>
                {presentation.marking.length === 0 ? (
                  <p className="empty-copy">Empty marking.</p>
                ) : (
                  <ul>
                    {presentation.marking.map((entry) => (
                      <li key={entry.place}>
                        <strong>{entry.place}</strong>: {entry.summary}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              <section>
                <h3>
                  {stale
                    ? `Enabled transitions at last valid revision ${retained?.revision}`
                    : "Enabled transitions"}
                </h3>
                {presentation.enabledTransitions.length === 0 ? (
                  <p className="empty-copy">None.</p>
                ) : (
                  <ul>
                    {presentation.enabledTransitions.map((transition) => (
                      <li key={transition}>{transition}</li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          )}
        </section>

        <section
          aria-describedby="history-revision-scope"
          aria-labelledby="history-heading"
          className="information-region history-region"
        >
          <h2 id="history-heading">History</h2>
          <p className="retained-revision-label" id="history-revision-scope">
            {revisionScope ?? "No resolved revision."}
          </p>
          {retained === null ? (
            <p className="empty-copy">No simulation history.</p>
          ) : (
            <ol className="history-list">
              {retained.history.snapshots.map((_, index) => {
                const current = retained.history.cursor === index;
                const selectable = historyEnabled && !current;
                return (
                  <li key={index}>
                    <button
                      aria-current={current ? "step" : undefined}
                      aria-disabled={!selectable}
                      onClick={(event) => {
                        if (!selectable) {
                          event.preventDefault();
                          return;
                        }
                        onHistorySelect(index);
                      }}
                      type="button"
                    >
                      {index === 0 ? "Root marking" : `Completed fire ${index}`}
                    </button>
                  </li>
                );
              })}
            </ol>
          )}
        </section>
        </>
      )}
    />
  );
}
