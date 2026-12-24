import { describe, expect, it } from "vitest";

import { checkDraft, fixPrompt, parseMustList, parseMustRule } from "./must-check.ts";
import { revisionOf, sectionHash, sectionText, skillSections } from "./sections.ts";

const WRITING = "---\nname: writing\ndescription: Copy and wording for client-facing text.\n---\n# Writing\n\n## Openers\n\nOpen with the point.\n\n## Words\n\nPlain words.\n";

describe("sections", () => {
  it("splits a skill at its ## headings and hashes each one on its own", () => {
    expect(skillSections(WRITING).map((section) => section.title)).toEqual(["(top)", "Openers", "Words"]);
    const changed = WRITING.replace("Plain words.", "Plainer words.");
    expect(sectionHash(changed, "Openers")).toBe(sectionHash(WRITING, "Openers"));
    expect(sectionHash(changed, "Words")).not.toBe(sectionHash(WRITING, "Words"));
    expect(sectionText(WRITING, "openers")).toContain("Open with the point.");
    expect(revisionOf("a".repeat(64))).toHaveLength(12);
  });
});

describe("must-list", () => {
  const rules = parseMustList(['Never open with "hey <name>"', 'Never use "sprint", "synergy"', "Keep the price table on one page"]);

  it("catches a greeting opener and a banned word, and leaves rules it cannot check to the bot", () => {
    expect(checkDraft("Hey Deepa, here is the plan.", rules).map((violation) => violation.found)).toEqual(["Hey Deepa"]);
    expect(checkDraft("Plan: a two-week Sprint, then review.", rules).map((violation) => violation.found)).toEqual(["Sprint"]);
    expect(checkDraft("Here is the plan for the two weeks.", rules)).toEqual([]);
    expect(rules[2]!.check).toBeUndefined();
  });

  it("reads \"No …\" as banned words only when the words are quoted", () => {
    expect(parseMustRule('No "synergy" or "leverage"').check).toEqual({ kind: "banned", words: ["synergy", "leverage"] });
    expect(parseMustRule("No more than three bullets").check).toBeUndefined();
    expect(parseMustRule("No filler").check).toBeUndefined();
  });

  it("asks for one fix naming each broken rule and the words it found", () => {
    const draft = "Hey Deepa, the sprint plan is below.";
    const prompt = fixPrompt(draft, "writing", checkDraft(draft, rules));
    expect(prompt).toContain(draft);
    expect(prompt).toContain("Hey Deepa");
    expect(prompt).toContain("sprint");
  });
});
