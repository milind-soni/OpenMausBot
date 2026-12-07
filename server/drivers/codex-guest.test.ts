import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { codexDisabledNativeSkillArgs, codexTurnConfigArgs } from "./codex-guest.ts";

describe("codexDisabledNativeSkillArgs", () => {
  it("disables every personal Codex skill when the setting is off", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-user-skills-"));
    const skill = join(home, ".codex", "skills", "pdf", "SKILL.md");
    const agents = join(home, ".agents", "skills", "review", "SKILL.md");
    mkdirSync(join(skill, ".."), { recursive: true });
    mkdirSync(join(agents, ".."), { recursive: true });
    writeFileSync(skill, "# pdf\n");
    writeFileSync(agents, "# review\n");
    const args = codexDisabledNativeSkillArgs({ codexUserSkills: false }, { HOME: home, CODEX_HOME: join(home, ".codex") });
    expect(args[0]).toBe("-c");
    expect(args[1]).toContain(`{path=${JSON.stringify(skill)},enabled=false}`);
    expect(args[1]).toContain(`{path=${JSON.stringify(agents)},enabled=false}`);
    expect(codexTurnConfigArgs({ codexUserSkills: false }, { HOME: home, CODEX_HOME: join(home, ".codex") })).toEqual(args);
    expect(codexDisabledNativeSkillArgs({}, { HOME: home, CODEX_HOME: join(home, ".codex") })).toEqual([]);
  });
});
