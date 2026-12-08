import { describe, expect, it } from "vitest";

import { splitChangeList } from "./check-work.ts";

describe("splitChangeList", () => {
  it("takes every change list out of the answer and keeps their text", () => {
    expect(splitChangeList("Fixed chapter.\n\n<what-changed>\n- dusk -> dawn\n</what-changed>")).toEqual({ answer: "Fixed chapter.", changes: "- dusk -> dawn" });
    expect(splitChangeList("<WHAT-CHANGED>- a</WHAT-CHANGED>\nBody\n<what-changed>- b</what-changed>")).toEqual({ answer: "Body", changes: "- a\n\n- b" });
  });

  it("hides a list still being written", () => {
    expect(splitChangeList("Fixed chapter.\n<what-changed>\n- dusk")).toEqual({ answer: "Fixed chapter.", changes: "- dusk" });
  });

  it("hides the end of a list an earlier message of the reply opened", () => {
    expect(splitChangeList("- second\n</what-changed>\nAfter.")).toEqual({ answer: "After.", changes: "- second" });
    expect(splitChangeList("- second</what-changed> <what-changed>- third</what-changed>")).toEqual({ answer: "", changes: "- second\n\n- third" });
  });

  it("leaves an answer with no list exactly as written", () => {
    expect(splitChangeList("  Plain answer with a <b>tag</b>.\n")).toEqual({ answer: "  Plain answer with a <b>tag</b>.\n", changes: "" });
  });
});
