import {compilePetrinetText} from "@velocitron/core";
import {describe, expect, it, vi} from "vitest";

import {resolveComposition} from "../../../src/browser/workspace/resolve-composition.js";

const PRODUCER = `net producer
(work) -task-> [produce] -task-> (out)
[produce] handler "produce_handler"
(out) port output task
`;

const CONSUMER = `net consumer
(in) -task-> [consume] -task-> (done)
[consume] handler "consume_handler"
(in) port input task
`;

const COMPOSITION = `composition combo
use "producer.petrinet" as prod
use "consumer.petrinet" as cons
wire prod.(out) -> cons.(in)
`;

/** A readFile backed by a fixed path→source map; missing paths reject. */
function fakeReadFile(files: Record<string, string>) {
  return vi.fn(async (path: string): Promise<{source: string}> => {
    const source = files[path];
    if (source === undefined) throw new Error(`no such file: ${path}`);
    return {source};
  });
}

async function resolve(
  files: Record<string, string>,
  composition: string,
  sourcePath: string,
) {
  const compiled = compilePetrinetText(composition, sourcePath);
  if (compiled.documentKind !== "composition") {
    throw new Error("expected a composition document");
  }
  return resolveComposition({
    document: compiled.document as never,
    sourcePath,
    readFile: fakeReadFile(files),
    compile: compilePetrinetText,
  });
}

describe("resolveComposition", () => {
  it("resolves sibling refs, merges them, and fuses the wired ports", async () => {
    // given: a composition and its two sibling nets at the workspace root
    const files = {
      "producer.petrinet": PRODUCER,
      "consumer.petrinet": CONSUMER,
    };

    // when: resolving
    const result = await resolve(files, COMPOSITION, "combo.petrinet");

    // then: it yields one merged net
    expect(result.error).toBeUndefined();
    const net = result.net;
    expect(net).toBeDefined();
    const placeNames = new Set(net?.places.map((place) => place.name));
    // and: the wired ports fused into a single shared place named after the source
    expect(placeNames.has("prod.out")).toBe(true);
    expect(placeNames.has("cons.in")).toBe(false);
    // and: the fused place carries the fusion tag
    const fused = net?.places.find((place) => place.name === "prod.out");
    expect(fused?.annotations?.fusion).toBe(true);
  });

  it("reads each referenced file once even across duplicate refs", async () => {
    // given: a document referencing the producer twice under two aliases
    // (built directly; the DSL forbids two `use` facts for one ref)
    const document = {
      nets: [
        {ref: "producer.petrinet", alias: "a"},
        {ref: "producer.petrinet", alias: "b"},
      ],
      wires: [],
    } as const;
    const files = {"producer.petrinet": PRODUCER};
    const readFile = fakeReadFile(files);

    // when: resolving
    const result = await resolveComposition({
      document,
      sourcePath: "combo.petrinet",
      readFile,
      compile: compilePetrinetText,
    });

    // then: it succeeds and read the shared ref exactly once
    expect(result.error).toBeUndefined();
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it("defaults an omitted alias to the referenced net's name", async () => {
    // given: a document whose refs omit the alias (built directly — the
    // compiler cannot derive the default, since it never reads the ref file;
    // deriving from the net's name is the resolver's schema-bypassing job)
    const document = {
      nets: [{ref: "producer.petrinet"}, {ref: "consumer.petrinet"}],
      wires: [
        {from: {net: "producer", port: "out"}, to: {net: "consumer", port: "in"}},
      ],
    } as const;
    const files = {
      "producer.petrinet": PRODUCER,
      "consumer.petrinet": CONSUMER,
    };

    // when: resolving
    const result = await resolveComposition({
      document,
      sourcePath: "combo.petrinet",
      readFile: fakeReadFile(files),
      compile: compilePetrinetText,
    });

    // then: qualified names use the net-name-derived aliases
    expect(result.error).toBeUndefined();
    const placeNames = new Set(result.net?.places.map((place) => place.name));
    expect(placeNames.has("producer.work")).toBe(true);
    expect(placeNames.has("producer.out")).toBe(true);
    expect(placeNames.has("consumer.done")).toBe(true);
  });

  it("resolves refs relative to the composition file's directory", async () => {
    // given: a composition in nets/ referencing siblings in lib/ via ..
    const composition = `composition combo
use "../lib/producer.petrinet" as prod
use "../lib/consumer.petrinet" as cons
wire prod.(out) -> cons.(in)
`;
    const files = {
      "lib/producer.petrinet": PRODUCER,
      "lib/consumer.petrinet": CONSUMER,
    };

    // when: resolving from a nested source path
    const result = await resolve(files, composition, "nets/combo.petrinet");

    // then: the refs resolve into lib/ and merge
    expect(result.error).toBeUndefined();
    expect(result.net?.places.map((place) => place.name)).toContain("prod.work");
  });

  it("rejects a ref that escapes the workspace root", async () => {
    // given: a ref climbing above the root
    const composition = `composition combo
use "../../secrets/producer.petrinet" as prod
`;
    const files = {"producer.petrinet": PRODUCER};

    // when: resolving from the root
    const result = await resolve(files, composition, "combo.petrinet");

    // then: it fails with an invalid-ref-path diagnostic naming the ref
    expect(result.error?.kind).toBe("invalid-ref-path");
    expect(result.error?.ref).toBe("../../secrets/producer.petrinet");
  });

  it("surfaces a read failure with a diagnostic naming the ref path", async () => {
    // given: a composition whose consumer ref is missing on disk
    const files = {"producer.petrinet": PRODUCER};

    // when: resolving
    const result = await resolve(files, COMPOSITION, "combo.petrinet");

    // then: it fails with a ref-read-failed diagnostic naming the missing ref
    expect(result.error?.kind).toBe("ref-read-failed");
    expect(result.error?.ref).toBe("consumer.petrinet");
    expect(result.error?.message).toContain("consumer.petrinet");
  });

  it("rejects a nested composition reference", async () => {
    // given: a ref that is itself a composition
    const nested = `composition inner
use "producer.petrinet" as p
`;
    const composition = `composition outer
use "inner.petrinet" as inner
`;
    const files = {
      "inner.petrinet": nested,
      "producer.petrinet": PRODUCER,
    };

    // when: resolving
    const result = await resolve(files, composition, "outer.petrinet");

    // then: it fails with nested-composition-unsupported
    expect(result.error?.kind).toBe("nested-composition-unsupported");
    expect(result.error?.ref).toBe("inner.petrinet");
  });

  it("rejects duplicate resolved aliases", async () => {
    // given: a document with two refs colliding on the same alias
    // (built directly; the DSL rejects duplicate aliases at compile time)
    const document = {
      nets: [
        {ref: "producer.petrinet", alias: "dup"},
        {ref: "consumer.petrinet", alias: "dup"},
      ],
      wires: [],
    } as const;
    const files = {
      "producer.petrinet": PRODUCER,
      "consumer.petrinet": CONSUMER,
    };

    // when: resolving
    const result = await resolveComposition({
      document,
      sourcePath: "combo.petrinet",
      readFile: fakeReadFile(files),
      compile: compilePetrinetText,
    });

    // then: it fails with a duplicate-alias diagnostic
    expect(result.error?.kind).toBe("duplicate-alias");
  });
});
