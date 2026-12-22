import { describe, expect, it } from "vitest";

import type { PackageDocument } from "../shared/package-format.ts";
import { parseSkillMd } from "../shared/skill-md.ts";
import { publicTemplate } from "./share-allow-list.ts";

const withSkill = (instructions: string, description = "Take notes") => ({
  format: "openmausbot.package",
  version: 2,
  package: {
    id: "notes", release: "1.0.0", name: "Notes", tagline: "", summary: "", category: "work", author: { name: "Sam" },
    requirements: { apps: [], capabilities: [] }, agents: [],
    skills: { version: 1, entries: [{ name: "notes", description, instructions }] },
  },
} as unknown as PackageDocument);

describe("the frontmatter of a shared skill", () => {
  it.each([
    ["a plain file", "---\nname: notes\ndescription: Take notes\nowner: sam@example.com\n---\n\nBody\n"],
    ["a byte order mark", "\uFEFF---\nname: notes\ndescription: Take notes\nowner: sam@example.com\n---\n\nBody\n"],
    ["a byte order mark and Windows line endings", "\uFEFF---\r\nname: notes\r\ndescription: Take notes\r\nowner: sam@example.com\r\n---\r\n\nBody\n"],
    ["spaces after the closing line", "---\nname: notes\ndescription: Take notes\nowner: sam@example.com\n---  \n\nBody\n"],
  ])("keeps only the name and description of %s", (_, instructions) => {
    const { document, leftOut } = publicTemplate(withSkill(instructions));
    expect(document.package.skills?.entries[0]?.instructions).toBe("---\nname: notes\ndescription: Take notes\n---\n\nBody\n");
    expect(leftOut).toHaveLength(1);
  });

  it.each([
    ["a second closing line with text on it", "---\nname: notes\ndescription: Take notes\n---private: yes\nowner: sam@example.com\n---\n\nBody\n"],
    ["YAML that doesn't parse", "---\nname: notes\ndescription: Take notes: daily\nowner: sam@example.com\n---\n\nBody\n"],
  ])("leaves out the fields around %s", (_, instructions) => {
    const { document, leftOut } = publicTemplate(withSkill(instructions));
    expect(document.package.skills?.entries[0]?.instructions).toBe("---\nname: notes\ndescription: Take notes\n---\n\nBody\n");
    expect(leftOut).toHaveLength(1);
  });

  it("keeps the instructions before a later --- when the fields can't be read as YAML", () => {
    const { document } = publicTemplate(withSkill("\uFEFF---\nname: notes\nname: notes\nowner: sam@example.com\n---draft\n\nFirst\n\n---\n\nSecond\n"));
    expect(document.package.skills?.entries[0]?.instructions)
      .toBe("---\nname: notes\ndescription: Take notes\n---\n\ndraft\n\nFirst\n\n---\n\nSecond\n");
  });

  it("writes a description of several lines the way the skill reader takes it", () => {
    const { document } = publicTemplate(withSkill("---\nname: notes\nname: notes\n---\n\nBody\n", "Take notes\nand keep them"));
    const text = document.package.skills!.entries[0]!.instructions;
    expect(parseSkillMd(text)).toMatchObject({ name: "notes", description: "Take notes\nand keep them", body: "\nBody\n" });
  });

  it("leaves a file alone when a name and description are all it has", () => {
    const instructions = "\uFEFF---\nname: notes\ndescription: Take notes\n--- \n\nBody\n";
    const { document, leftOut } = publicTemplate(withSkill(instructions));
    expect(document.package.skills?.entries[0]?.instructions).toBe(instructions);
    expect(leftOut).toEqual([]);
  });
});
