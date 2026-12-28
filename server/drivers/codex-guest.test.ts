import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { codexDisabledNativeSkillArgs, codexTurnConfigArgs } from "./codex-guest.ts";

describe("codexDisabledNativeSkillArgs", () => {
  it("does not expand a cycle of skill directories", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-loop-"));
    const root = join(home, ".codex", "skills");
    try {
      mkdirSync(join(root, "pdf"), { recursive: true });
      writeFileSync(join(root, "pdf", "SKILL.md"), "# pdf");
      symlinkSync(root, join(root, "back"), "junction");
      const args = codexDisabledNativeSkillArgs({ codexUserSkills: false }, { HOME: home, CODEX_HOME: join(home, ".codex") });
      expect(args[1]).toContain("pdf");
      expect(args[1]).not.toContain("back");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("disables every personal Codex skill when the setting is off", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-user-skills-"));
    const skill = join(home, ".codex", "skills", "pdf", "SKILL.md");
    const agents = join(home, ".agents", "skills", "review", "SKILL.md");
    const nested = join(home, ".codex", "skills", "group", "pdf", "SKILL.md");
    const odd = join(home, ".agents", "skills", "My_Skills", "SKILL.md");
    for (const file of [skill, agents, nested, odd]) {
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, "# skill\n");
    }
    const args = codexDisabledNativeSkillArgs({ codexUserSkills: false }, { HOME: home, CODEX_HOME: join(home, ".codex") });
    expect(args[0]).toBe("-c");
    for (const file of [skill, agents, nested, odd]) {
      expect(args[1]).toContain(`{path=${JSON.stringify(file)},enabled=false}`);
    }
    expect(codexTurnConfigArgs({ codexUserSkills: false }, { HOME: home, CODEX_HOME: join(home, ".codex") })).toEqual(args);
    expect(codexDisabledNativeSkillArgs({}, { HOME: home, CODEX_HOME: join(home, ".codex") })).toEqual([]);
  });
});
