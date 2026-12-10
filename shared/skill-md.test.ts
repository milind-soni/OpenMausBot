import { describe, expect, it } from "vitest";
import { DESCRIPTION_MAX, parseSkillMd, readSkillFrontmatter } from "./skill-md.ts";

function skill(description: string): string {
  return `---\nname: consent-review\ndescription: ${description}\nlicense: CC-BY-4.0\ntags: privacy, review\n---\n# Review\nKeep this body.\n`;
}

describe("multiline skill descriptions", () => {
  it.each([
    [">", "Review consent and privacy.\n"],
    [">-", "Review consent and privacy."],
    [">+", "Review consent and privacy.\n"],
    ["|", "Review consent\nand privacy.\n"],
    ["|-", "Review consent\nand privacy."],
    ["|+", "Review consent\nand privacy.\n"],
    [">2-", "Review consent and privacy."],
    [">-2", "Review consent and privacy."],
    [">- # When to use this skill", "Review consent and privacy."],
  ])("reads %s and preserves the following fields and body", (header, description) => {
    expect(parseSkillMd(skill(`${header}\n  Review consent\n  and privacy.`))).toMatchObject({
      name: "consent-review", description, license: "CC-BY-4.0", tags: ["privacy", "review"],
      body: "# Review\nKeep this body.\n",
    });
  });

  it("preserves folded paragraphs and more-indented lines", () => {
    const raw = skill(">-\n  First paragraph.\n\n  Second paragraph.\n    An example.\n  Last line.");
    expect(parseSkillMd(raw)).toMatchObject({
      description: "First paragraph.\nSecond paragraph.\n  An example.\nLast line.",
    });
  });

  it.each([[">-", "First."], [">", "First.\n"], [">+", "First.\n\n\n"]])(
    "applies %s chomping to trailing blank lines", (header, description) => {
      expect(parseSkillMd(skill(`${header}\n  First.\n\n`))).toMatchObject({ description });
    },
  );

  it("reads CRLF and BOM files when the description is the final field", () => {
    const raw = "\uFEFF---\nname: consent-review\ndescription: >-\n  Review consent\n  and privacy.\n---\nBody\n";
    expect(parseSkillMd(raw.replaceAll("\n", "\r\n"))).toMatchObject({
      description: "Review consent and privacy.", body: "Body\r\n",
    });
  });

  it("keeps key-shaped text, tags, aliases and comments inside the scalar as text", () => {
    const raw = skill("|-\n  name: another-name\n  !tag &anchor *alias\n  # part of the description");
    expect(parseSkillMd(raw)).toMatchObject({
      name: "consent-review", description: "name: another-name\n!tag &anchor *alias\n# part of the description",
    });
  });

  it.each([">-", "|-\n  ", ">+\n\n"])('rejects an empty block %j', (description) => {
    expect(parseSkillMd(skill(description))).toHaveProperty("error");
  });

  it("checks the decoded description length", () => {
    expect(parseSkillMd(skill(`>-\n  ${"x".repeat(DESCRIPTION_MAX)}`))).toMatchObject({
      description: "x".repeat(DESCRIPTION_MAX),
    });
    expect(parseSkillMd(skill(`>-\n  ${"x".repeat(DESCRIPTION_MAX + 1)}`))).toHaveProperty("error");
  });

  it.each(["> not-a-header\n  Text", ">-\n  First\n Second"])(
    "rejects malformed block scalars without throwing", (description) => {
      expect(() => parseSkillMd(skill(description))).not.toThrow();
      expect(parseSkillMd(skill(description))).toHaveProperty("error");
      expect(readSkillFrontmatter(skill(description))).toBeNull();
    },
  );

  it("preserves single-line plain, quoted and generated descriptions", () => {
    for (const description of ["Plain: with a colon", '"Quoted: with a colon"', "'>-'", '"|-"']) {
      expect(parseSkillMd(skill(description))).toMatchObject({
        description: description.replace(/^["']|["']$/g, ""),
      });
    }
  });
});
