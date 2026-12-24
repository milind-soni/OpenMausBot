import { describe, expect, it } from "vitest";
import { isTruthyFrontmatterFlag, parseSkillMd } from "./skill-md.ts";

describe("disable-model-invocation frontmatter", () => {
  it("reads true/yes/1 as set and other values as unset", () => {
    for (const value of ["true", "TRUE", " yes ", "1"]) {
      expect(isTruthyFrontmatterFlag(value)).toBe(true);
    }
    for (const value of [undefined, "", "false", "0", "no", "maybe"]) {
      expect(isTruthyFrontmatterFlag(value)).toBe(false);
    }
  });

  it("parses disable-model-invocation onto ParsedSkill", () => {
    const gated = parseSkillMd("---\nname: gated\ndescription: Only when typed.\ndisable-model-invocation: true\n---\n\nBody.\n");
    expect(gated).toMatchObject({ name: "gated", disableModelInvocation: true });
    const open = parseSkillMd("---\nname: open\ndescription: Always listed.\n---\n\nBody.\n");
    expect(open).toMatchObject({ name: "open" });
    expect("disableModelInvocation" in (open as object) ? (open as { disableModelInvocation?: true }).disableModelInvocation : undefined).toBeUndefined();
  });
});
