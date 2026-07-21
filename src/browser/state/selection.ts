import type { MarkingChoice } from "./types.js";

function lexicalNames(names: readonly string[]): readonly string[] {
  return [...new Set(names)].sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
}

export function chooseInitialView(
  authoredViewNames: readonly string[],
): string | null {
  const names = lexicalNames(authoredViewNames);
  return names.includes("default") ? "default" : names[0] ?? null;
}

export function buildMarkingChoices(
  hasAuthoredInitial: boolean,
  namedMarkings: readonly string[],
): readonly MarkingChoice[] {
  const named = lexicalNames(namedMarkings).filter((name) => name !== "initial");
  return [
    {
      name: "initial",
      origin: hasAuthoredInitial ? "authored-initial" : "empty-initial",
    },
    ...named.map(
      (name): MarkingChoice => ({ name, origin: "named" }),
    ),
  ];
}
