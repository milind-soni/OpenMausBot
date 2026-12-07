import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { installLibrarySkill } from "./skill-library.ts";
import { recordSkillUse, recordSkillUses, renameSkillUsage, skillsUsedByTools, skillUsageFor } from "./skill-usage.ts";

const T0 = Date.now();

function library(...names: string[]): string {
  const root = join(mkdtempSync(join(tmpdir(), "omb-skill-usage-")), "skills-library");
  for (const name of names) {
    const installed = installLibrarySkill({ name, instructions: `---\nname: ${name}\ndescription: ${name} skill\n---\nDo ${name}.`, source: "test", reviewState: "approved", root });
    if ("error" in installed) throw new Error(installed.error);
  }
  return root;
}

describe("skill usage", () => {
  it("counts uses with the bot and time", () => {
    const root = library("alpha");
    recordSkillUse("alpha", "bot-1", T0, root);
    recordSkillUse("alpha", "bot-2", T0 + 5, root);
    expect(skillUsageFor(root).alpha).toEqual({ uses: 2, lastUsedAt: T0 + 5, lastBotId: "bot-2" });
  });

  it("records a turn's uses in one write", () => {
    const root = library("alpha", "beta");
    recordSkillUses([{ name: "alpha", botId: "bot-1" }, { name: "beta", botId: "bot-2" }, { name: "../x", botId: "bot-1" }], T0, root);
    expect(skillUsageFor(root)).toEqual({ alpha: { uses: 1, lastUsedAt: T0, lastBotId: "bot-1" }, beta: { uses: 1, lastUsedAt: T0, lastBotId: "bot-2" } });
  });

  it("finds skills loaded by a Skill call or a SKILL.md read inside the library", () => {
    const known = new Set(["alpha", "beta", "gamma", "delta"]);
    expect(skillsUsedByTools([
      { name: "Skill", input: "{\"skill\":\"alpha\"}" },
      { name: "Read", input: "{\"file_path\":\"/data/skills-library/skills/beta/SKILL.md\"}" },
      { name: "Read", input: "/data/skills-library/skills/unknown/SKILL.md" },
      { name: "Read", input: "{\"file_path\":\"/data/bots/b1/skills/delta/SKILL.md\"}" },
      { name: "Bash", input: "echo gamma" },
    ], known, "/data/skills-library").sort()).toEqual(["alpha", "beta"]);
  });

  it("counts a Windows SKILL.md read from its stored JSON preview", () => {
    const root = "C:\\Users\\Owner\\AppData\\Roaming\\OpenMausBot\\skills-library";
    const input = JSON.stringify({ file_path: "C:\\Users\\owner\\AppData\\Roaming\\OpenMausBot\\skills-library\\skills\\alpha\\SKILL.md" });
    const truncated = `${JSON.stringify({ file_path: "C:/Users/Owner/AppData/Roaming/OpenMausBot/skills-library/skills/beta/SKILL.md", limit: 1 }).slice(0, -3)}`;
    const privateCopy = JSON.stringify({ file_path: "C:\\Users\\Owner\\OpenMausBot\\bots\\b1\\skills\\gamma\\SKILL.md" });
    expect(skillsUsedByTools([
      { name: "Read", input },
      { name: "Read", input: truncated },
      { name: "Read", input: privateCopy },
    ], new Set(["alpha", "beta", "gamma"]), root).sort()).toEqual(["alpha", "beta"]);
  });

  it("counts a read of a staged copy (Antigravity) as a use of the library skill it was staged from", () => {
    const root = library("alpha");
    const copy = join(tmpdir(), "profile", "antigravity-acp", "omb-skills", "a".repeat(64), "SKILL.md");
    const privateCopy = join(tmpdir(), "profile", "antigravity-acp", "omb-skills", "b".repeat(64), "SKILL.md");
    const staged = new Map([[copy, join(root, "skills", "alpha", "SKILL.md")], [privateCopy, join(tmpdir(), "bot", "skills", "alpha", "SKILL.md")]]);
    const known = new Set(["alpha"]);
    expect(skillsUsedByTools([{ name: "read_file", input: JSON.stringify({ path: copy }) }], known, root, staged)).toEqual(["alpha"]);
    expect(skillsUsedByTools([{ name: "read_file", input: JSON.stringify({ path: privateCopy }) }], known, root, staged)).toEqual([]);
    expect(skillsUsedByTools([{ name: "read_file", input: JSON.stringify({ path: copy }) }], known, root)).toEqual([]);
  });

  it("keeps the count across a rename", () => {
    const root = library("alpha");
    recordSkillUse("alpha", "bot-1", T0, root);
    renameSkillUsage("alpha", "alpha-two", root);
    expect(skillUsageFor(root)).toEqual({ "alpha-two": { uses: 1, lastUsedAt: T0, lastBotId: "bot-1" } });
  });
});
