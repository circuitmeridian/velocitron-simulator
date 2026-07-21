import {
  Engine,
  HandlerRegistry,
  parseNet,
  type FiringContext,
  type FiringRecord,
  type InjectionRecord,
  type Journal,
  type Marking,
} from "@velocitron/core";
import { describe, expect, it, vi } from "vitest";

import {
  STRUCTURAL_HANDLER_REF_PREFIX,
  prepareStructuralSimulation,
} from "../../../src/browser/simulation";

const FIRING_CONTEXT: FiringContext = Object.freeze({
  firingId: "test/foreign/0",
  attempt: 0,
  netId: "test",
  timestamps: Object.freeze({ fired_at: "2026-01-01T00:00:00.000Z" }),
});

describe("structural simulation adapter", () => {
  it("leaves the core enabled-handlerless HandlerNotFound failure atomic", () => {
    const net = parseNet({
      name: "core-handlerless",
      places: [{ name: "out", accepts: ["done"] }],
      transitions: [{ name: "emit" }],
      arcs: [{
        from: { transition: "emit" },
        to: { place: "out" },
        produce: { type: "done", destination: "out", data: { source: "literal" } },
      }],
    });
    const marking: Marking = Object.freeze({});
    const engine = new Engine(new HandlerRegistry());

    expect(engine.enabledTransitions(net, marking, { attempt: 3 })).toEqual(["emit"]);
    const result = engine.fire(net, marking, "emit", { attempt: 3 });

    expect(result.marking).toBe(marking);
    expect(result.record).toMatchObject({
      transition: "emit",
      attempt: 3,
      status: "failed",
      inputTokens: {},
      outputTokens: {},
      error: {
        type: "HandlerNotFound",
        message: "transition \"emit\" has no handler",
      },
    });
    expect(marking).toEqual({});
  });

  it("projects handlerless transitions into successful structural firing", () => {
    const net = parseNet({
      name: "projected",
      places: [{ name: "out", accepts: ["done"] }],
      transitions: [{ name: "emit" }],
      arcs: [{
        from: { transition: "emit" },
        to: { place: "out" },
        produce: { type: "done", destination: "out" },
      }],
    });

    const prepared = prepareStructuralSimulation(net);
    const result = new Engine(prepared.registry).fire(
      prepared.net,
      Object.freeze({}),
      "emit",
      { attempt: 0 },
    );

    expect(prepared.net.transitions[0]?.handler).toBe(
      `${STRUCTURAL_HANDLER_REF_PREFIX}0`,
    );
    expect(result.record.status).toBe("completed");
    expect(result.record.error).toBeNull();
    expect(result.record.outputTokens).toEqual({ out: [{ type: "done", data: {} }] });
    expect(result.marking).toEqual({ out: [{ type: "done", data: {} }] });
    expect(prepared.warnings).toEqual([{ code: "simulator.structural.projected-handlerless", kind: "synthetic-handler", message: "Structural simulation assigned deterministic behavior to handlerless transitions.", affectedSemanticIds: ["transition:emit"] }]);
  });

  it("replaces authored and shared refs with transition-specific template dispatch", () => {
    const net = parseNet({
      name: "shared-authored",
      places: [
        { name: "left-out", accepts: ["left"] },
        { name: "right-out", accepts: ["right"] },
      ],
      transitions: [
        { name: "left", handler: "shared" },
        { name: "right", handler: "shared" },
      ],
      arcs: [
        {
          from: { transition: "left" },
          to: { place: "left-out" },
          produce: { type: "left", destination: "left-out", data: { owner: "left" } },
        },
        {
          from: { transition: "right" },
          to: { place: "right-out" },
          produce: { type: "right", destination: "right-out", data: { owner: "right" } },
        },
      ],
    });

    const prepared = prepareStructuralSimulation(net);
    const projectedRefs = prepared.net.transitions.map((transition) => transition.handler);
    const structuralRef = projectedRefs[0];
    expect(structuralRef).toBeDefined();
    expect(projectedRefs).toEqual([structuralRef, structuralRef]);
    expect(projectedRefs.every((handler) => (
      handler?.startsWith(STRUCTURAL_HANDLER_REF_PREFIX) === true
    ))).toBe(true);
    expect(projectedRefs).not.toContain("shared");
    expect(() => prepared.registry.resolveTransition("shared")).toThrowError(
      'transition handler "shared" is not registered',
    );

    const engine = new Engine(prepared.registry);
    const left = engine.fire(prepared.net, {}, "left", { attempt: 0 });
    const right = engine.fire(prepared.net, {}, "right", { attempt: 0 });

    expect(prepared.net).not.toBe(net);
    expect(left.record.outputTokens).toEqual({
      "left-out": [{ type: "left", data: { owner: "left" } }],
    });
    expect(right.record.outputTokens).toEqual({
      "right-out": [{ type: "right", data: { owner: "right" } }],
    });
    expect(left.record.outputTokens).not.toHaveProperty("right-out");
    expect(right.record.outputTokens).not.toHaveProperty("left-out");

    const mismatch = prepared.registry.resolveTransition(structuralRef!)({
      transitionId: "foreign",
      inputTokens: {},
      firingContext: FIRING_CONTEXT,
    });
    expect(mismatch).toMatchObject({
      status: "failed",
      outputTokens: {},
      error: { type: "StructuralSimulationDispatchMismatch" },
    });
    expect(prepared.warnings).toEqual([{ code: "simulator.structural.replaced-authored-handler", kind: "synthetic-handler", message: "Structural simulation replaced authored transition behavior with deterministic produce-template output.", affectedSemanticIds: ["transition:left", "transition:right"] }]);
  });

  it("emits one declaration-ordered token per B02 parallel produce template", () => {
    const net = parseNet({
      name: "parallel-templates",
      places: [{ name: "out", accepts: ["item", "other"] }],
      transitions: [{ name: "emit" }],
      arcs: [
        {
          from: { transition: "emit" },
          to: { place: "out" },
          produce: {
            type: "item",
            destination: "out",
            data: { sequence: 1, nested: { literal: true } },
          },
        },
        {
          from: { transition: "emit" },
          to: { place: "out" },
          produce: { type: "item", destination: "out" },
        },
        {
          from: { transition: "emit" },
          to: { place: "out" },
          produce: { type: "item", destination: "out" },
        },
        {
          from: { transition: "emit" },
          to: { place: "out" },
          produce: { type: "other", destination: "out", data: { sequence: 4 } },
        },
      ],
    });
    const literalData = net.arcs[0]?.produce?.data;
    const prepared = prepareStructuralSimulation(net);

    const result = new Engine(prepared.registry).fire(
      prepared.net,
      {},
      "emit",
      { attempt: 0 },
    );
    const tokens = result.record.outputTokens.out;

    expect(tokens).toEqual([
      { type: "item", data: { sequence: 1, nested: { literal: true } } },
      { type: "item", data: {} },
      { type: "item", data: {} },
      { type: "other", data: { sequence: 4 } },
    ]);
    expect(tokens).toHaveLength(net.arcs.length);
    expect(tokens?.[0]?.data).toBe(literalData);
    expect(Object.isFrozen(tokens?.[0]?.data)).toBe(true);
    expect(Object.isFrozen((tokens?.[0]?.data.nested) as object)).toBe(true);
    expect(Object.isFrozen(tokens?.[1]?.data)).toBe(true);
    expect(Object.isFrozen(tokens?.[2]?.data)).toBe(true);
    expect(tokens?.[1]?.data).not.toBe(tokens?.[2]?.data);
  });

  it("leaves consume and read binding and commit behavior to Engine", () => {
    const net = parseNet({
      name: "engine-inputs",
      places: [
        { name: "consume-in", accepts: ["job"] },
        { name: "read-in", accepts: ["permission"] },
        { name: "out", accepts: ["done"] },
      ],
      transitions: [{ name: "complete" }],
      arcs: [
        {
          from: { place: "consume-in" },
          to: { transition: "complete" },
          consume: { type: "job", mode: "consume", weight: 1 },
        },
        {
          from: { place: "read-in" },
          to: { transition: "complete" },
          consume: { type: "permission", mode: "read", weight: 1 },
        },
        {
          from: { transition: "complete" },
          to: { place: "out" },
          produce: { type: "done", destination: "out" },
        },
      ],
    });
    const consumed = Object.freeze({ type: "job", data: Object.freeze({ id: 1 }) });
    const read = Object.freeze({ type: "permission", data: Object.freeze({ role: "operator" }) });
    const marking: Marking = Object.freeze({
      "consume-in": Object.freeze([consumed]),
      "read-in": Object.freeze([read]),
    });
    const prepared = prepareStructuralSimulation(net);

    const result = new Engine(prepared.registry).fire(
      prepared.net,
      marking,
      "complete",
      { attempt: 0 },
    );

    expect(result.record.inputTokens).toEqual({
      "consume-in": [consumed],
      "read-in": [read],
    });
    expect(result.marking["consume-in"]).toEqual([]);
    expect(result.marking["read-in"]).toEqual([read]);
    expect(result.marking.out).toEqual([{ type: "done", data: {} }]);
    expect(marking).toEqual({
      "consume-in": [consumed],
      "read-in": [read],
    });
  });

  it("registers named conditions as exact true and discloses every affected ID", () => {
    const net = parseNet({
      name: "named-conditions",
      places: [
        { name: "in", accepts: ["job"] },
        { name: "out", accepts: ["done"] },
      ],
      transitions: [{ name: "go", guard: "allowed" }],
      arcs: [
        {
          from: { place: "in" },
          to: { transition: "go" },
          consume: {
            type: "job",
            mode: "consume",
            weight: 1,
            predicate: { handler: "selected" },
          },
        },
        {
          from: { transition: "go" },
          to: { place: "out" },
          produce: { type: "done", destination: "out" },
        },
      ],
    });
    const marking: Marking = Object.freeze({
      in: Object.freeze([{ type: "job", data: Object.freeze({ id: 7 }) }]),
    });
    const coreEngine = new Engine(new HandlerRegistry());

    expect(coreEngine.enabledTransitions(net, marking, { attempt: 0 })).toEqual([]);
    const coreAttempt = coreEngine.fire(net, marking, "go", { attempt: 0 });
    expect(coreAttempt.marking).toBe(marking);
    expect(coreAttempt.record.error?.type).toBe("NotEnabled");

    const guardOnlyRegistry = new HandlerRegistry();
    guardOnlyRegistry.registerGuard("allowed", () => true);
    const predicateMissingEngine = new Engine(guardOnlyRegistry);
    expect(predicateMissingEngine.enabledTransitions(net, marking, { attempt: 0 }))
      .toEqual([]);
    expect(() => predicateMissingEngine.validate(net)).toThrowError(
      expect.objectContaining({ kind: "predicate", handlerName: "selected" }),
    );

    const prepared = prepareStructuralSimulation(net);
    const preparedEngine = new Engine(prepared.registry);
    expect(prepared.registry.resolveGuard("allowed")({
      transitionId: "go",
      inputTokens: {},
      firingContext: FIRING_CONTEXT,
    })).toBe(true);
    expect(prepared.registry.resolvePredicate("selected")({
      token: { type: "job", data: {} },
      firingContext: FIRING_CONTEXT,
    })).toBe(true);
    expect(preparedEngine.enabledTransitions(prepared.net, marking, { attempt: 0 }))
      .toEqual(["go"]);
    expect(preparedEngine.fire(prepared.net, marking, "go", { attempt: 0 }).record.status)
      .toBe("completed");
    expect(prepared.warnings).toEqual([
      { code: "simulator.structural.projected-handlerless", kind: "synthetic-handler", message: "Structural simulation assigned deterministic behavior to handlerless transitions.", affectedSemanticIds: ["transition:go"] },
      { code: "simulator.structural.named-guard-true", kind: "always-true-named-condition", message: "Structural simulation treats named transition guards as true.", affectedSemanticIds: ["transition:go"] },
      { code: "simulator.structural.named-predicate-true", kind: "always-true-named-condition", message: "Structural simulation treats named arc predicates as true.", affectedSemanticIds: ["arc:0"] },
    ]);
  });

  it("keeps inline CEL predicates and synchronous timer conditions adapter-neutral", () => {
    const net = parseNet({
      name: "core-conditions",
      places: [
        { name: "in", accepts: ["job"] },
        { name: "clock", accepts: ["clock"] },
      ],
      transitions: [
        { name: "cel-false" },
        { name: "timer-false", timer: { clock: "clock", cel: "false" } },
        { name: "timer-true", timer: { clock: "clock", cel: "clock.ready == true" } },
      ],
      arcs: [{
        from: { place: "in" },
        to: { transition: "cel-false" },
        consume: {
          type: "job",
          mode: "consume",
          weight: 1,
          predicate: { cel: "false" },
        },
      }],
    });
    const marking: Marking = Object.freeze({
      in: Object.freeze([{ type: "job", data: Object.freeze({}) }]),
      clock: Object.freeze([{
        type: "clock",
        data: Object.freeze({ ready: true }),
      }]),
    });
    const prepared = prepareStructuralSimulation(net);
    const engine = new Engine(prepared.registry);

    expect(prepared.net.transitions[1]?.timer).toBe(net.transitions[1]?.timer);
    expect(prepared.net.transitions[2]?.timer).toBe(net.transitions[2]?.timer);
    expect(engine.enabledTransitions(prepared.net, marking, { attempt: 0 })).toEqual([
      "timer-true",
    ]);
    expect(engine.fire(prepared.net, marking, "cel-false", { attempt: 0 }).record.error?.type)
      .toBe("NotEnabled");
    expect(engine.fire(prepared.net, marking, "timer-false", { attempt: 0 }).record.error?.type)
      .toBe("NotEnabled");
    expect(engine.fire(prepared.net, marking, "timer-true", { attempt: 0 }).record.status)
      .toBe("completed");
    expect(prepared.warnings.map((entry) => entry.code)).toEqual([
      "simulator.structural.projected-handlerless",
    ]);
  });

  it("allocates collision-free refs and warnings deterministically in source order", () => {
    const net = parseNet({
      name: "deterministic",
      places: [{ name: "in", accepts: ["job"] }],
      transitions: [
        { name: "projected-first", guard: "shared-guard" },
        { name: "reserved-zero", handler: `${STRUCTURAL_HANDLER_REF_PREFIX}0` },
        { name: "reserved-two", handler: `${STRUCTURAL_HANDLER_REF_PREFIX}2`, guard: "shared-guard" },
        { name: "projected-second" },
        { name: "shared-first", handler: "shared-authored" },
        { name: "shared-second", handler: "shared-authored" },
      ],
      arcs: [
        {
          from: { place: "in" },
          to: { transition: "projected-first" },
          consume: {
            type: "job",
            mode: "read",
            weight: 1,
            predicate: { handler: "same-predicate" },
          },
        },
        {
          from: { place: "in" },
          to: { transition: "projected-second" },
          consume: {
            type: "job",
            mode: "read",
            weight: 1,
            predicate: { handler: "same-predicate" },
          },
        },
        {
          from: { place: "in" },
          to: { transition: "shared-first" },
          consume: {
            type: "job",
            mode: "read",
            weight: 1,
            predicate: { cel: "true" },
          },
        },
      ],
    });

    const first = prepareStructuralSimulation(net);
    const second = prepareStructuralSimulation(net);

    const firstHandlerRefs = first.net.transitions.map((transition) => transition.handler);
    expect(firstHandlerRefs).toEqual([
      `${STRUCTURAL_HANDLER_REF_PREFIX}1`,
      `${STRUCTURAL_HANDLER_REF_PREFIX}3`,
      `${STRUCTURAL_HANDLER_REF_PREFIX}4`,
      `${STRUCTURAL_HANDLER_REF_PREFIX}5`,
      `${STRUCTURAL_HANDLER_REF_PREFIX}6`,
      `${STRUCTURAL_HANDLER_REF_PREFIX}6`,
    ]);
    expect(firstHandlerRefs.every((handler) => (
      handler?.startsWith(STRUCTURAL_HANDLER_REF_PREFIX) === true
    ))).toBe(true);
    expect(second.net.transitions.map((transition) => transition.handler)).toEqual(
      first.net.transitions.map((transition) => transition.handler),
    );
    for (const authoredRef of [
      `${STRUCTURAL_HANDLER_REF_PREFIX}0`,
      `${STRUCTURAL_HANDLER_REF_PREFIX}2`,
      "shared-authored",
    ]) {
      expect(() => first.registry.resolveTransition(authoredRef)).toThrowError(
        `transition handler ${JSON.stringify(authoredRef)} is not registered`,
      );
    }
    expect(first.warnings).toEqual(second.warnings);
    expect(first.warnings).toEqual([
      { code: "simulator.structural.projected-handlerless", kind: "synthetic-handler", message: "Structural simulation assigned deterministic behavior to handlerless transitions.", affectedSemanticIds: [
        "transition:projected-first",
        "transition:projected-second",
      ] },
      { code: "simulator.structural.replaced-authored-handler", kind: "synthetic-handler", message: "Structural simulation replaced authored transition behavior with deterministic produce-template output.", affectedSemanticIds: [
        "transition:reserved-zero",
        "transition:reserved-two",
        "transition:shared-first",
        "transition:shared-second",
      ] },
      { code: "simulator.structural.named-guard-true", kind: "always-true-named-condition", message: "Structural simulation treats named transition guards as true.", affectedSemanticIds: [
        "transition:projected-first",
        "transition:reserved-two",
      ] },
      { code: "simulator.structural.named-predicate-true", kind: "always-true-named-condition", message: "Structural simulation treats named arc predicates as true.", affectedSemanticIds: ["arc:0", "arc:1"] },
    ]);
  });

  it("rebinds every transition without mutating canonical Net values", () => {
    const net = parseNet({
      name: "identity",
      annotations: { net: { retained: true } },
      places: [{
        name: "clock",
        accepts: ["clock"],
        annotations: { place: { retained: true } },
      }],
      transitions: [
        {
          name: "projected",
          timer: { clock: "clock", cel: "true" },
          annotations: { transition: { retained: true } },
        },
        {
          name: "authored",
          handler: "authored",
          annotations: { transition: { authored: true } },
        },
      ],
      arcs: [{
        from: { transition: "projected" },
        to: { place: "clock" },
        produce: { type: "clock", destination: "clock", data: { tick: 1 } },
        annotations: { arc: { retained: true } },
      }],
      initialMarking: {
        clock: [{ type: "clock", data: { ready: true } }],
      },
    });
    const before = JSON.stringify(net);
    const projected = net.transitions[0];
    const authored = net.transitions[1];

    const prepared = prepareStructuralSimulation(net);

    expect(JSON.stringify(net)).toBe(before);
    expect(net.transitions[0]).toBe(projected);
    expect(net.transitions[0]?.handler).toBeUndefined();
    expect(net.transitions[1]?.handler).toBe("authored");
    expect(prepared.net).not.toBe(net);
    expect(prepared.net.places).toBe(net.places);
    expect(prepared.net.arcs).toBe(net.arcs);
    expect(prepared.net.annotations).toBe(net.annotations);
    expect(prepared.net.initialMarking).toBe(net.initialMarking);
    expect(prepared.net.transitions).not.toBe(net.transitions);
    expect(prepared.net.transitions[0]).not.toBe(projected);
    expect(prepared.net.transitions[0]?.timer).toBe(projected?.timer);
    expect(prepared.net.transitions[0]?.annotations).toBe(projected?.annotations);
    expect(prepared.net.transitions[1]).not.toBe(authored);
    expect(prepared.net.transitions[1]?.handler?.startsWith(
      STRUCTURAL_HANDLER_REF_PREFIX,
    )).toBe(true);
    expect(prepared.net.transitions[1]?.handler).not.toBe("authored");
    expect(prepared.net.transitions[1]?.annotations).toBe(authored?.annotations);
    expect(Object.isFrozen(net)).toBe(true);
    expect(Object.isFrozen(net.transitions)).toBe(true);
    expect(Object.isFrozen(net.arcs[0]?.annotations)).toBe(true);
    expect(Object.isFrozen(prepared.net)).toBe(true);
    expect(Object.isFrozen(prepared.net.transitions)).toBe(true);
    expect(Object.isFrozen(prepared.net.transitions[0])).toBe(true);
    expect(Object.isFrozen(prepared.net.transitions[1])).toBe(true);
    expect(Object.isFrozen(prepared.warnings)).toBe(true);
    expect(prepared.warnings.every((entry) => (
      Object.isFrozen(entry) && Object.isFrozen(entry.affectedSemanticIds)
    ))).toBe(true);
  });

  it("does not add history behavior around disabled core attempts", () => {
    const net = parseNet({
      name: "disabled-history",
      places: [{ name: "in", accepts: ["job"] }],
      transitions: [{ name: "blocked" }],
      arcs: [{
        from: { place: "in" },
        to: { transition: "blocked" },
        consume: { type: "job", mode: "consume", weight: 1 },
      }],
    });
    const recordFiring = vi.fn<(record: FiringRecord) => void>();
    const recordDepositViolation = vi.fn<(record: FiringRecord) => void>();
    const recordInjection = vi.fn<(record: InjectionRecord) => void>();
    const journal: Journal = {
      recordFiring,
      recordDepositViolation,
      recordInjection,
    };

    const prepared = prepareStructuralSimulation(net);
    expect(recordFiring).not.toHaveBeenCalled();

    const engine = new Engine(prepared.registry, { journal });
    const marking: Marking = Object.freeze({});
    expect(engine.enabledTransitions(prepared.net, marking, { attempt: 4 })).toEqual([]);
    expect(recordFiring).not.toHaveBeenCalled();

    const result = engine.fire(prepared.net, marking, "blocked", { attempt: 4 });
    expect(result.marking).toBe(marking);
    expect(result.record.error?.type).toBe("NotEnabled");
    expect(recordFiring).toHaveBeenCalledTimes(1);
    expect(recordFiring).toHaveBeenCalledWith(result.record);
    expect(recordDepositViolation).not.toHaveBeenCalled();
    expect(recordInjection).not.toHaveBeenCalled();
  });

  it("computes produce-cel template data from the consumed binding (ADR 0023)", () => {
    // The Reisig counter: sell consumes {n: 5} and the projected structural
    // handler emits the computed fallback {n: 4} — real computation, not a
    // synthetic constant.
    const net = parseNet({
      name: "counter",
      places: [{ name: "counter", accepts: ["count"] }],
      transitions: [{ name: "sell" }],
      arcs: [
        {
          from: { place: "counter" },
          to: { transition: "sell" },
          consume: { type: "count" },
        },
        {
          from: { transition: "sell" },
          to: { place: "counter" },
          produce: {
            type: "count",
            destination: "counter",
            cel: '{"n": binding.counter[0].n - 1}',
          },
        },
      ],
    });

    const prepared = prepareStructuralSimulation(net);
    const engine = new Engine(prepared.registry);
    const marking: Marking = Object.freeze({
      counter: [{ type: "count", data: { n: 5 } }],
    });

    const result = engine.fire(prepared.net, marking, "sell", { attempt: 0 });

    expect(result.record.status).toBe("completed");
    expect(result.marking).toEqual({
      counter: [{ type: "count", data: { n: 4 } }],
    });
  });

  it("mixes computed, literal, and bare templates on one transition", () => {
    const net = parseNet({
      name: "mixed",
      places: [
        { name: "counter", accepts: ["count"] },
        { name: "audit", accepts: ["mark"] },
        { name: "pings", accepts: ["ping"] },
      ],
      transitions: [{ name: "sell" }],
      arcs: [
        {
          from: { place: "counter" },
          to: { transition: "sell" },
          consume: { type: "count" },
        },
        {
          from: { transition: "sell" },
          to: { place: "counter" },
          produce: {
            type: "count",
            destination: "counter",
            cel: '{"n": binding.counter[0].n - 1}',
          },
        },
        {
          from: { transition: "sell" },
          to: { place: "audit" },
          produce: { type: "mark", destination: "audit", data: { fixed: true } },
        },
        {
          from: { transition: "sell" },
          to: { place: "pings" },
          produce: { type: "ping", destination: "pings" },
        },
      ],
    });

    const prepared = prepareStructuralSimulation(net);
    const engine = new Engine(prepared.registry);
    const result = engine.fire(
      prepared.net,
      Object.freeze({ counter: [{ type: "count", data: { n: 2 } }] }),
      "sell",
      { attempt: 0 },
    );

    expect(result.record.status).toBe("completed");
    expect(result.marking).toEqual({
      counter: [{ type: "count", data: { n: 1 } }],
      audit: [{ type: "mark", data: { fixed: true } }],
      pings: [{ type: "ping", data: {} }],
    });
  });

  it("fails atomically when a produce-cel evaluation cannot complete", () => {
    // A missing field (eval error) and a non-object result each surface as a
    // failed structural firing with the marking untouched.
    const evalErrorNet = parseNet({
      name: "eval-error",
      places: [{ name: "counter", accepts: ["count"] }],
      transitions: [{ name: "sell" }],
      arcs: [
        {
          from: { place: "counter" },
          to: { transition: "sell" },
          consume: { type: "count" },
        },
        {
          from: { transition: "sell" },
          to: { place: "counter" },
          produce: {
            type: "count",
            destination: "counter",
            cel: '{"n": binding.counter[0].n - 1}',
          },
        },
      ],
    });
    const preparedEvalError = prepareStructuralSimulation(evalErrorNet);
    const wrongField: Marking = Object.freeze({
      counter: [{ type: "count", data: { wrong_field: 5 } }],
    });
    const evalErrorResult = new Engine(preparedEvalError.registry).fire(
      preparedEvalError.net,
      wrongField,
      "sell",
      { attempt: 0 },
    );
    expect(evalErrorResult.record.status).toBe("failed");
    expect(evalErrorResult.record.error?.type).toBe(
      "StructuralSimulationProduceCelError",
    );
    expect(evalErrorResult.record.error?.message).toContain('"counter"');
    expect(evalErrorResult.marking).toBe(wrongField);

    const nonObjectNet = parseNet({
      name: "non-object",
      places: [{ name: "counter", accepts: ["count"] }],
      transitions: [{ name: "sell" }],
      arcs: [
        {
          from: { place: "counter" },
          to: { transition: "sell" },
          consume: { type: "count" },
        },
        {
          from: { transition: "sell" },
          to: { place: "counter" },
          produce: {
            type: "count",
            destination: "counter",
            cel: "binding.counter[0].n - 1",
          },
        },
      ],
    });
    const preparedNonObject = prepareStructuralSimulation(nonObjectNet);
    const counter: Marking = Object.freeze({
      counter: [{ type: "count", data: { n: 5 } }],
    });
    const nonObjectResult = new Engine(preparedNonObject.registry).fire(
      preparedNonObject.net,
      counter,
      "sell",
      { attempt: 0 },
    );
    expect(nonObjectResult.record.status).toBe("failed");
    expect(nonObjectResult.record.error?.message).toContain(
      "must yield a JSON object",
    );
    expect(nonObjectResult.marking).toBe(counter);
  });
});
