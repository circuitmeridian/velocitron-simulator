import {
  HandlerRegistry,
  createDefaultCelAdapter,
  type Net,
  type OutputTokens,
  type ProduceTemplate,
  type ReadonlyJsonObject,
  type Token,
  type TokenBinding,
  type TransitionHandlerOutput,
} from "@velocitron/core";
import type { StructuralWarning } from "../state/types.js";

export const STRUCTURAL_HANDLER_REF_PREFIX =
  "@velocitron/simulator/structural-transition/";

export type StructuralSimulationWarningCode =
  | "simulator.structural.projected-handlerless"
  | "simulator.structural.replaced-authored-handler"
  | "simulator.structural.named-guard-true"
  | "simulator.structural.named-predicate-true";

export interface StructuralSimulationWarning extends StructuralWarning {
  readonly code: StructuralSimulationWarningCode;
  readonly message: string;
  /** App-local stable IDs: transition names and declaration-order arc addresses. */
  readonly affectedSemanticIds: readonly string[];
}

export interface PreparedStructuralSimulation {
  readonly net: Net;
  readonly registry: HandlerRegistry;
  readonly warnings: readonly StructuralSimulationWarning[];
}

const EMPTY_METADATA: ReadonlyJsonObject = Object.freeze({});
const EMPTY_OUTPUT_TOKENS: OutputTokens = Object.freeze({});

const WARNING_MESSAGES: Readonly<
  Record<StructuralSimulationWarningCode, string>
> = Object.freeze({
  "simulator.structural.projected-handlerless":
    "Structural simulation assigned deterministic behavior to handlerless transitions.",
  "simulator.structural.replaced-authored-handler":
    "Structural simulation replaced authored transition behavior with deterministic produce-template output.",
  "simulator.structural.named-guard-true":
    "Structural simulation treats named transition guards as true.",
  "simulator.structural.named-predicate-true":
    "Structural simulation treats named arc predicates as true.",
});
const WARNING_KIND_BY_CODE: Readonly<
  Record<StructuralSimulationWarningCode, StructuralWarning["kind"]>
> = Object.freeze({
  "simulator.structural.projected-handlerless": "synthetic-handler",
  "simulator.structural.replaced-authored-handler": "synthetic-handler",
  "simulator.structural.named-guard-true": "always-true-named-condition",
  "simulator.structural.named-predicate-true": "always-true-named-condition",
});

/** Evaluates produce-template CEL over the ADR 0023 binding environment. */
type ProduceCelEvaluator = (
  expression: string,
  inputTokens: TokenBinding,
) => unknown;

function makeProduceCelEvaluator(): ProduceCelEvaluator {
  const adapter = createDefaultCelAdapter();
  const programs = new Map<string, unknown>();
  return (expression, inputTokens) => {
    let program = programs.get(expression);
    if (program === undefined) {
      program = adapter.compile(expression);
      programs.set(expression, program);
    }
    const binding = Object.create(null) as Record<string, unknown>;
    for (const [place, tokens] of Object.entries(inputTokens)) {
      binding[place] = tokens.map((token) => token.data);
    }
    return adapter.evaluate(program, { binding } as ReadonlyJsonObject);
  };
}

function isPlainJsonObject(value: unknown): value is ReadonlyJsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function produceCelFailure(
  destination: string,
  reason: string,
): TransitionHandlerOutput {
  return Object.freeze({
    status: "failed",
    outputTokens: EMPTY_OUTPUT_TOKENS,
    error: Object.freeze({
      type: "StructuralSimulationProduceCelError",
      message: `produce cel into ${JSON.stringify(destination)} ${reason}`,
    }),
    metadata: EMPTY_METADATA,
  });
}

function completedOutput(
  templates: readonly ProduceTemplate[],
  inputTokens: TokenBinding,
  evaluateProduceCel: ProduceCelEvaluator,
): TransitionHandlerOutput {
  const grouped = Object.create(null) as Record<string, Token[]>;

  for (const template of templates) {
    let data: ReadonlyJsonObject;
    if (template.cel !== undefined) {
      // The computed fallback (ADR 0023): the same expression the engine
      // would evaluate for an uncovered pair, over the same binding map.
      let result: unknown;
      try {
        result = evaluateProduceCel(template.cel, inputTokens);
      } catch {
        return produceCelFailure(template.destination, "failed to evaluate");
      }
      if (!isPlainJsonObject(result)) {
        return produceCelFailure(
          template.destination,
          "must yield a JSON object",
        );
      }
      data = result;
    } else {
      data = template.data ?? Object.freeze({});
    }
    const token: Token = Object.freeze({ type: template.type, data });
    (grouped[template.destination] ??= []).push(token);
  }

  for (const tokens of Object.values(grouped)) Object.freeze(tokens);

  return Object.freeze({
    status: "completed",
    outputTokens: Object.freeze(grouped),
    error: null,
    metadata: EMPTY_METADATA,
  });
}

function mismatchedDispatch(
  handlerRef: string,
  transitionId: string,
): TransitionHandlerOutput {
  return Object.freeze({
    status: "failed",
    outputTokens: EMPTY_OUTPUT_TOKENS,
    error: Object.freeze({
      type: "StructuralSimulationDispatchMismatch",
      message: `Structural handler ${JSON.stringify(handlerRef)} is not assigned to transition ${JSON.stringify(transitionId)}.`,
    }),
    metadata: EMPTY_METADATA,
  });
}

function warning(
  code: StructuralSimulationWarningCode,
  affectedSemanticIds: readonly string[],
): StructuralSimulationWarning {
  return Object.freeze({
    code,
    kind: WARNING_KIND_BY_CODE[code],
    message: WARNING_MESSAGES[code],
    affectedSemanticIds: Object.freeze([...affectedSemanticIds]),
  });
}

/**
 * Projects a validated core Net into visibly synthetic, structural simulation.
 * The adapter binds behavior only; Engine retains all firing semantics.
 */
export function prepareStructuralSimulation(
  net: Net,
): PreparedStructuralSimulation {
  const reservedRefs = new Set<string>();
  for (const transition of net.transitions) {
    if (transition.handler !== undefined) reservedRefs.add(transition.handler);
  }

  let nextSyntheticRef = 0;
  const allocateStructuralRef = (): string => {
    let handler: string;
    do {
      handler = `${STRUCTURAL_HANDLER_REF_PREFIX}${nextSyntheticRef}`;
      nextSyntheticRef += 1;
    } while (reservedRefs.has(handler));
    reservedRefs.add(handler);
    return handler;
  };
  const structuralRefByAuthoredRef = new Map<string, string>();
  const projectedTransitionIds: string[] = [];
  const authoredTransitionIds: string[] = [];
  const guardTransitionIds: string[] = [];

  const transitions = net.transitions.map((transition) => {
    if (transition.guard !== undefined) {
      guardTransitionIds.push(`transition:${transition.name}`);
    }

    let handler: string;
    if (transition.handler === undefined) {
      projectedTransitionIds.push(`transition:${transition.name}`);
      handler = allocateStructuralRef();
    } else {
      authoredTransitionIds.push(`transition:${transition.name}`);
      const sharedHandler = structuralRefByAuthoredRef.get(transition.handler);
      if (sharedHandler === undefined) {
        handler = allocateStructuralRef();
        structuralRefByAuthoredRef.set(transition.handler, handler);
      } else {
        handler = sharedHandler;
      }
    }

    return Object.freeze({ ...transition, handler });
  });

  const preparedNet: Net = net.transitions.length > 0
    ? Object.freeze({ ...net, transitions: Object.freeze(transitions) })
    : net;

  const templatesByTransition = new Map<string, ProduceTemplate[]>();
  const predicateArcIds: string[] = [];
  const predicateRefs = new Set<string>();

  for (let index = 0; index < net.arcs.length; index += 1) {
    const arc = net.arcs[index];
    if (arc === undefined) continue;
    if (arc.produce !== undefined) {
      const transitionId = arc.from.transition;
      let templates = templatesByTransition.get(transitionId);
      if (templates === undefined) {
        templates = [];
        templatesByTransition.set(transitionId, templates);
      }
      templates.push(arc.produce);
      continue;
    }
    const predicateRef = arc.consume.predicate?.handler;
    if (predicateRef !== undefined) {
      predicateRefs.add(predicateRef);
      predicateArcIds.push(`arc:${index}`);
    }
  }

  const transitionIdsByHandlerRef = new Map<string, Set<string>>();
  for (const transition of preparedNet.transitions) {
    const handlerRef = transition.handler;
    if (handlerRef === undefined) continue;
    let transitionIds = transitionIdsByHandlerRef.get(handlerRef);
    if (transitionIds === undefined) {
      transitionIds = new Set();
      transitionIdsByHandlerRef.set(handlerRef, transitionIds);
    }
    transitionIds.add(transition.name);
  }

  const registry = new HandlerRegistry();
  const evaluateProduceCel = makeProduceCelEvaluator();
  for (const [handlerRef, transitionIds] of transitionIdsByHandlerRef) {
    registry.registerTransition(handlerRef, (input) => {
      if (!transitionIds.has(input.transitionId)) {
        return mismatchedDispatch(handlerRef, input.transitionId);
      }
      return completedOutput(
        templatesByTransition.get(input.transitionId) ?? [],
        input.inputTokens,
        evaluateProduceCel,
      );
    });
  }

  const guardRefs = new Set<string>();
  for (const transition of net.transitions) {
    if (transition.guard !== undefined) guardRefs.add(transition.guard);
  }
  for (const guardRef of guardRefs) registry.registerGuard(guardRef, () => true);
  for (const predicateRef of predicateRefs) {
    registry.registerPredicate(predicateRef, () => true);
  }

  const warnings: StructuralSimulationWarning[] = [];
  if (projectedTransitionIds.length > 0) {
    warnings.push(warning(
      "simulator.structural.projected-handlerless",
      projectedTransitionIds,
    ));
  }
  if (authoredTransitionIds.length > 0) {
    warnings.push(warning(
      "simulator.structural.replaced-authored-handler",
      authoredTransitionIds,
    ));
  }
  if (guardTransitionIds.length > 0) {
    warnings.push(warning(
      "simulator.structural.named-guard-true",
      guardTransitionIds,
    ));
  }
  if (predicateArcIds.length > 0) {
    warnings.push(warning(
      "simulator.structural.named-predicate-true",
      predicateArcIds,
    ));
  }

  return Object.freeze({
    net: preparedNet,
    registry,
    warnings: Object.freeze(warnings),
  });
}
