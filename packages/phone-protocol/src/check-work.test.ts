import { describe, expect, it } from "vitest";

import { changeListOpen, splitChangeList } from "./check-work.ts";

describe("splitChangeList", () => {
  it("takes every change list out of the answer and keeps their text", () => {
    expect(splitChangeList("Fixed chapter.\n\n<what-changed>\n- dusk -> dawn\n</what-changed>")).toEqual({ answer: "Fixed chapter.", changes: "- dusk -> dawn" });
    expect(splitChangeList("<WHAT-CHANGED>- a</WHAT-CHANGED>\nBody\n<what-changed>- b</what-changed>")).toEqual({ answer: "Body", changes: "- a\n\n- b" });
  });

  it("hides a list still being written", () => {
    expect(splitChangeList("Fixed chapter.\n<what-changed>\n- dusk")).toEqual({ answer: "Fixed chapter.", changes: "- dusk" });
  });

  it("hides the rest of a list an earlier message of the fix opened", () => {
    expect(splitChangeList("- second\n</what-changed>\nAfter.", true)).toEqual({ answer: "After.", changes: "- second" });
    expect(splitChangeList("- second", true)).toEqual({ answer: "", changes: "- second" });
    expect(splitChangeList("- second</what-changed> <what-changed>- third</what-changed>", true)).toEqual({ answer: "", changes: "- second\n\n- third" });
  });

  it("keeps the words before a closing tag that closes nothing", () => {
    expect(splitChangeList("Use </what-changed>.")).toEqual({ answer: "Use </what-changed>.", changes: "" });
  });

  it("knows whether a message leaves a list open", () => {
    expect(changeListOpen("Fixed.\n<what-changed>\n- a")).toBe(true);
    expect(changeListOpen("- b", true)).toBe(true);
    expect(changeListOpen("- c\n</what-changed>", true)).toBe(false);
    expect(changeListOpen("- c</what-changed><What-Changed>- d", true)).toBe(true);
    expect(changeListOpen("Plain.")).toBe(false);
  });

  it("leaves an answer with no list exactly as written", () => {
    expect(splitChangeList("  Plain answer with a <b>tag</b>.\n")).toEqual({ answer: "  Plain answer with a <b>tag</b>.\n", changes: "" });
  });

  it("can preserve leading code indentation when stripping change lists", () => {
    const raw = "    if ready:\n        run()\n\n<what-changed>\n- fixed\n</what-changed>";
    expect(splitChangeList(raw, false, { preserveIndentation: true })).toEqual({
      answer: "    if ready:\n        run()",
      changes: "- fixed",
    });
    expect(splitChangeList(raw)).toEqual({
      answer: "if ready:\n        run()",
      changes: "- fixed",
    });
    expect(splitChangeList("- second\n</what-changed>\n    if ready:\n        run()\n", true, { preserveIndentation: true })).toEqual({
      answer: "    if ready:\n        run()",
      changes: "- second",
    });
  });
});
