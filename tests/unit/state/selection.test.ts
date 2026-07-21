import { describe, expect, it } from "vitest";

import {
  buildMarkingChoices,
  chooseInitialView,
} from "../../../src/browser/state/selection.js";

describe("deterministic authored selections", () => {
  it("chooses default first and otherwise uses ECMAScript lexical order", () => {
    expect(chooseInitialView(["zeta", "default", "alpha"])).toBe("default");
    expect(chooseInitialView(["ä", "Z", "a"])).toBe("Z");
    expect(chooseInitialView([])).toBeNull();
  });

  it("lists initial first with an empty fallback and named markings lexically", () => {
    expect(buildMarkingChoices(false, ["zeta", "alpha", "initial", "alpha"]))
      .toEqual([
        { name: "initial", origin: "empty-initial" },
        { name: "alpha", origin: "named" },
        { name: "zeta", origin: "named" },
      ]);
    expect(buildMarkingChoices(true, ["ready"])[0]).toEqual({
      name: "initial",
      origin: "authored-initial",
    });
  });
});
