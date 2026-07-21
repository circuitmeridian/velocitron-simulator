import {
  compilePetrinetText,
  Engine,
  type HandlerRegistry,
  type FiringRecord,
  type Marking,
  type Net,
  PetrinetDslError,
  PetrinetResourceError,
  parseCompositionShape,
  parseNet,
} from "@velocitron/core";

import {
  BrowserLayoutClient,
  LayoutClientError,
  type LayoutGeometry,
} from "../layout/client.js";
import {
  authoredNetMetadata,
  markingForSelection,
  projectCompleteAuthoredView,
  withLayoutFallbackWarning,
} from "../layout/views.js";
import { prepareStructuralSimulation } from "../simulation/structural.js";
import { resolveComposition } from "../workspace/resolve-composition.js";
import { buildMarkingChoices, chooseInitialView } from "./selection.js";
import type {
  FireEffectRequest,
  FireEffectResult,
  MarkingEffectResult,
  RevisionEffectRequest,
  SimulationStepRequest,
  SimulatorEffects,
  ViewEffectRequest,
  ViewEffectResult,
} from "./effects.js";
import type { StructuralWarning } from "./types.js";

interface StructuralSession {
  /** Structural projection with synthetic handler refs; Engine calls only. */
  readonly net: Net;
  /** Parsed net with authored handler refs; layout and display surfaces. */
  readonly authoredNet: Net;
  readonly registry: HandlerRegistry;
  readonly warnings: readonly StructuralWarning[];
  readonly viewNames: readonly string[];
}

type StructuralSessionOwner = symbol;

interface OwnedStructuralSession extends StructuralSession {
  readonly owner: StructuralSessionOwner;
}

const SIMULATOR_SOURCE_BYTES_LIMIT = 262_144;
const SIMULATOR_ELEMENTS_LIMIT = 500;
const SIMULATOR_ARCS_LIMIT = 2_000;

class SimulatorCompileEnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SimulatorCompileEnvelopeError";
  }
}

function enforceStrictSourceEnvelope(source: string): void {
  let byteLength = 0;
  for (let index = 0; index < source.length; index += 1) {
    const codeUnit = source.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const trailing = source.charCodeAt(index + 1);
      if (!(trailing >= 0xdc00 && trailing <= 0xdfff)) {
        throw new SimulatorCompileEnvelopeError(
          `Simulator source must be strict UTF-8: unpaired high surrogate at UTF-16 code-unit offset ${index}. Replace the unpaired surrogate before compiling.`,
        );
      }
      byteLength += 4;
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      throw new SimulatorCompileEnvelopeError(
        `Simulator source must be strict UTF-8: unpaired low surrogate at UTF-16 code-unit offset ${index}. Replace the unpaired surrogate before compiling.`,
      );
    } else if (codeUnit <= 0x7f) {
      byteLength += 1;
    } else if (codeUnit <= 0x7ff) {
      byteLength += 2;
    } else {
      byteLength += 3;
    }
    if (byteLength > SIMULATOR_SOURCE_BYTES_LIMIT) {
      throw new SimulatorCompileEnvelopeError(
        `Simulator source UTF-8 byte limit exceeded: at most ${SIMULATOR_SOURCE_BYTES_LIMIT} bytes are supported; the source exceeds the limit at ${byteLength} bytes. Reduce the source before compiling.`,
      );
    }
  }
}

function enforceTopologyEnvelope(net: Net): void {
  const elements = net.places.length + net.transitions.length;
  if (elements > SIMULATOR_ELEMENTS_LIMIT) {
    throw new SimulatorCompileEnvelopeError(
      `Simulator element limit exceeded: at most ${SIMULATOR_ELEMENTS_LIMIT} total places and transitions are supported; the compiled net contains ${elements}. Reduce the net before compiling.`,
    );
  }
  if (net.arcs.length > SIMULATOR_ARCS_LIMIT) {
    throw new SimulatorCompileEnvelopeError(
      `Simulator arc limit exceeded: at most ${SIMULATOR_ARCS_LIMIT} arcs are supported; the compiled net contains ${net.arcs.length}. Reduce the net before compiling.`,
    );
  }
}

export interface BrowserSimulatorEffectsOptions {
  readonly sourceId?: string;
  readonly debounceMilliseconds?: number;
  readonly layoutClient?: BrowserLayoutClient;
  /**
   * Workspace file reader. When present, a `documentKind: "composition"` source
   * whose revision carries a `sourcePath` is resolved (refs read via this
   * reader, compiled and merged in-browser) instead of being rejected as
   * unsupported. Absent in the default single-editor mode.
   */
  readonly workspace?: {
    readFile(path: string): Promise<{ readonly source: string }>;
  };
  /**
   * Compile seam. Defaults to `compilePetrinetText` from `@velocitron/core`.
   * Tests inject a stub here instead of spying on the packaged module
   * namespace, which ESM forbids for an external dependency.
   */
  readonly compile?: typeof compilePetrinetText;
}

export type BrowserSimulatorEffects = SimulatorEffects<
  Net,
  LayoutGeometry,
  Marking,
  FiringRecord
>;

function compilerDiagnostic(error: PetrinetDslError) {
  const diagnostic = error.diagnostic;
  const convertSpan = (span: typeof diagnostic.span) => ({
    source: span.source,
    start: {
      byteOffset: span.start.offset,
      line: span.start.line,
      column: span.start.column,
    },
    end: {
      byteOffset: span.end.offset,
      line: span.end.line,
      column: span.end.column,
    },
  });
  return {
    code: diagnostic.code,
    message: diagnostic.message,
    ...(diagnostic.help === undefined ? {} : { help: diagnostic.help }),
    span: convertSpan(diagnostic.span),
    ...(diagnostic.related === undefined
      ? {}
      : {
          related: diagnostic.related.map((related) => ({
            message: related.message,
            span: convertSpan(related.span),
          })),
        }),
  };
}

function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  const resolvers = (Promise as PromiseConstructor & {
    withResolvers<T>(): {
      readonly promise: Promise<T>;
      readonly resolve: (value: T | PromiseLike<T>) => void;
      readonly reject: (reason?: unknown) => void;
    };
  }).withResolvers<void>();
  const abort = () => {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    resolvers.reject(signal.reason);
  };
  const timer = setTimeout(() => {
    signal.removeEventListener("abort", abort);
    resolvers.resolve();
  }, milliseconds);
  signal.addEventListener("abort", abort, { once: true });
  return resolvers.promise;
}


export function createBrowserSimulatorEffects(
  options: BrowserSimulatorEffectsOptions = {},
): BrowserSimulatorEffects {
  const sourceId = options.sourceId ?? "simulator.petrinet";
  const debounceMilliseconds = options.debounceMilliseconds ?? 250;
  if (!Number.isFinite(debounceMilliseconds) || debounceMilliseconds < 0) {
    throw new RangeError("Simulator compile debounce must be a nonnegative finite number.");
  }
  const layoutClient = options.layoutClient ?? new BrowserLayoutClient();
  const workspace = options.workspace;
  const compile = options.compile ?? compilePetrinetText;
  const sessions = new Map<number, OwnedStructuralSession>();
  const resolutionOwners = new Map<number, StructuralSessionOwner>();
  let highestInstalledRevision = -1;

  const requireSession = (revision: number): StructuralSession => {
    const session = sessions.get(revision);
    if (session === undefined) {
      throw new Error(`No structural simulation session exists for revision ${revision}.`);
    }
    return session;
  };

  const pruneOlderSessions = (installedRevision: number): void => {
    for (const [revision, session] of sessions) {
      if (
        revision < installedRevision &&
        sessions.get(revision)?.owner === session.owner
      ) {
        sessions.delete(revision);
      }
    }
    for (const revision of resolutionOwners.keys()) {
      if (revision < installedRevision) resolutionOwners.delete(revision);
    }
  };

  const resolveGeometry = async (
    session: StructuralSession,
    revision: number,
    selectedView: string | null,
    signal: AbortSignal,
  ): Promise<ViewEffectResult<LayoutGeometry>> => {
    if (selectedView !== null) {
      const authored = projectCompleteAuthoredView(session.authoredNet, selectedView);
      if (authored !== null) {
        return { geometry: authored, warnings: session.warnings };
      }
    }
    const geometry = await layoutClient.request({
      revision,
      net: session.authoredNet,
      signal,
    });
    return {
      geometry,
      warnings: selectedView === null
        ? session.warnings
        : withLayoutFallbackWarning(session.warnings),
    };
  };

  const effects: BrowserSimulatorEffects = {
    async resolveRevision(
      request: RevisionEffectRequest<Net, LayoutGeometry, Marking, FiringRecord>,
    ): Promise<void> {
      const { dispatch, revision, signal, source, sourcePath } = request;
      const owner: StructuralSessionOwner =
        Symbol(`structural-session-${revision}`);
      resolutionOwners.set(revision, owner);
      let installed = false;
      const ownsResolution = (): boolean =>
        !signal.aborted &&
        resolutionOwners.get(revision) === owner &&
        revision >= highestInstalledRevision;
      try {
        await abortableDelay(debounceMilliseconds, signal);
        if (!ownsResolution()) return;
        dispatch({ type: "compile-started", revision });

        enforceStrictSourceEnvelope(source);
        const compiled = compile(source, sourceId);
        if (!ownsResolution()) return;
        let parsed: Net;
        if (compiled.documentKind === "composition") {
          const document = parseCompositionShape(compiled.document);
          if (workspace === undefined || sourcePath === undefined) {
            dispatch({
              type: "operation-failed",
              revision,
              operation: "composition-unsupported",
              message: "Composition simulation is not supported in the browser simulator.",
            });
            return;
          }
          const resolved = await resolveComposition({
            document,
            sourcePath,
            readFile: workspace.readFile,
            compile,
          });
          if (!ownsResolution()) return;
          if (resolved.error !== undefined) {
            dispatch({
              type: "operation-failed",
              revision,
              operation: "compile-failed",
              message: resolved.error.message,
            });
            return;
          }
          parsed = resolved.net;
        } else {
          parsed = parseNet(compiled.document);
        }
        enforceTopologyEnvelope(parsed);
        const prepared = prepareStructuralSimulation(parsed);
        const metadata = authoredNetMetadata(parsed);
        const selectedView = chooseInitialView(metadata.viewNames);
        const selectedMarking = "initial";
        const marking = markingForSelection(prepared.net, selectedMarking) as Marking;
        const session: OwnedStructuralSession = Object.freeze({
          owner,
          net: prepared.net,
          authoredNet: parsed,
          registry: prepared.registry,
          warnings: prepared.warnings,
          viewNames: metadata.viewNames,
        });
        if (!ownsResolution()) return;
        sessions.set(revision, session);
        const enabledTransitions = Object.freeze([
          ...new Engine(session.registry).enabledTransitions(session.net, marking, { attempt: 0 }),
        ]);
        dispatch({ type: "geometry-requested", revision, diagnostics: [] });
        const resolvedView = await resolveGeometry(
          session,
          revision,
          selectedView,
          signal,
        );
        if (!ownsResolution()) return;
        highestInstalledRevision = Math.max(highestInstalledRevision, revision);
        pruneOlderSessions(revision);
        installed = true;
        dispatch({
          type: "install-resolved",
          revision,
          installation: {
            net: session.authoredNet,
            geometry: resolvedView.geometry,
            warnings: resolvedView.warnings,
            availableViews: session.viewNames,
            selectedView,
            availableMarkings: buildMarkingChoices(
              Object.values(prepared.net.initialMarking ?? {}).some(
                (tokens) => tokens.length > 0,
              ),
              metadata.markingNames,
            ),
            selectedMarking,
            marking,
            enabledTransitions,
          },
        });
      } catch (error) {
        if (!ownsResolution()) return;
        if (error instanceof PetrinetDslError) {
          dispatch({
            type: "compile-rejected",
            revision,
            diagnostics: [compilerDiagnostic(error)],
          });
          return;
        }
        if (
          error instanceof PetrinetResourceError ||
          error instanceof SimulatorCompileEnvelopeError
        ) {
          dispatch({
            type: "operation-failed",
            revision,
            operation: "resource-limit",
            message: error.message,
          });
          return;
        }
        if (error instanceof LayoutClientError) {
          dispatch({
            type: "operation-failed",
            revision,
            operation: error.kind === "layout-limit" ? "resource-limit" : "layout-failed",
            message: error.message,
          });
          return;
        }
        dispatch({
          type: "operation-failed",
          revision,
          operation: "compile-failed",
          message: error instanceof Error ? error.message : "The current revision could not be compiled.",
        });
      } finally {
        if (!installed && sessions.get(revision)?.owner === owner) {
          sessions.delete(revision);
        }
        if (!installed && resolutionOwners.get(revision) === owner) {
          resolutionOwners.delete(revision);
        }
      }
    },

    fire(request: FireEffectRequest<Marking>): FireEffectResult<Marking, FiringRecord> {
      const session = requireSession(request.revision);
      const engine = new Engine(session.registry);
      const result = engine.fire(
        session.net,
        request.marking,
        request.transitionId,
        { attempt: request.attempt },
      );
      return {
        marking: result.marking,
        firing: result.record,
        enabledTransitions: Object.freeze([
          ...engine.enabledTransitions(session.net, result.marking, {
            attempt: request.attempt + 1,
          }),
        ]),
      };
    },

    enabledTransitions(request: SimulationStepRequest<Marking>): readonly string[] {
      const session = requireSession(request.revision);
      return Object.freeze([
        ...new Engine(session.registry).enabledTransitions(session.net, request.marking, {
          attempt: request.attempt,
        }),
      ]);
    },

    selectMarking(revision: number, selectedMarking: string): MarkingEffectResult<Marking> | null {
      const session = requireSession(revision);
      const marking = markingForSelection(session.net, selectedMarking);
      if (marking === null) return null;
      return {
        marking,
        enabledTransitions: Object.freeze([
          ...new Engine(session.registry).enabledTransitions(session.net, marking, { attempt: 0 }),
        ]),
      };
    },

    async resolveView(request: ViewEffectRequest): Promise<ViewEffectResult<LayoutGeometry>> {
      const session = requireSession(request.revision);
      if (!session.viewNames.includes(request.selectedView)) {
        throw new Error(`Unknown authored view ${JSON.stringify(request.selectedView)}.`);
      }
      return resolveGeometry(
        session,
        request.revision,
        request.selectedView,
        request.signal,
      );
    },
  };
  return effects;
}
