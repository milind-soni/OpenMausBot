import { describe, expect, it } from "vitest";

import { suggestionLevel } from "./suggestion-level.ts";

describe("the suggestion level", () => {
  it("is off until the person has chosen one", () => {
    expect(suggestionLevel(undefined)).toBe("off");
    expect(suggestionLevel({})).toBe("off");
    expect(suggestionLevel({ suggestions: "fewer" })).toBe("fewer");
  });
});
