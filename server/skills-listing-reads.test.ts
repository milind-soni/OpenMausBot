import { readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { installSkill, listSkills, manifestPath, readSkillFile, setSkillEnabled } from "./skills.ts";
import { workspaceDir } from "./workspace.ts";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});
afterEach(() => vi.mocked(readFileSync).mockClear());

const skillMd = (name: string, extra = "") => `---\nname: ${name}\ndescription: Does ${name}.\n${extra}---\n\n# ${name}\n`;
const GATED = "disable-model-invocation: true\n";

function botWithSkills(bot: string, names: readonly string[], extra = ""): string {
  for (const name of names) {
    expect(installSkill(bot, "src", [{ path: "SKILL.md", content: skillMd(name, extra) }])).toMatchObject({ name });
    expect(setSkillEnabled(bot, name, true)).toMatchObject({ enabled: true });
  }
  return bot;
}

function manifestReads(bot: string, run: () => void): number {
  vi.mocked(readFileSync).mockClear();
  run();
  return vi.mocked(readFileSync).mock.calls.filter(([path]) => path === manifestPath(bot)).length;
}

describe("listing a bot's skills", () => {
  it("reads the manifest the same number of times however many skills there are", () => {
    const names = (count: number) => Array.from({ length: count }, (_, index) => `skill-${index}`);
    const few = botWithSkills("listing-reads-few", names(2));
    const many = botWithSkills("listing-reads-many", names(20));
    expect(manifestReads(few, () => expect(listSkills(few)).toHaveLength(2))).toBe(1);
    expect(manifestReads(many, () => expect(listSkills(many)).toHaveLength(20))).toBe(1);
  });

  it("lists a skill whose SKILL.md changed after review as disabled, with its warning and without its new flags", () => {
    const bot = botWithSkills("listing-tampered", ["changed", "intact"]);
    writeFileSync(join(workspaceDir(bot), "skills", "changed", "SKILL.md"), skillMd("changed", GATED));
    const [changed, intact] = listSkills(bot);
    expect(changed).toMatchObject({ name: "changed", enabled: false, warnings: [expect.stringContaining("changed after review")] });
    expect(changed).not.toHaveProperty("disableModelInvocation");
    expect(intact).toMatchObject({ name: "intact", enabled: true, warnings: [] });
    expect(readSkillFile(bot, "changed")).toBeNull();
    expect(readSkillFile(bot, "intact")).toBe(skillMd("intact"));
  });

  it("reports disableModelInvocation only for the skill that sets it", () => {
    const bot = botWithSkills("listing-gated", ["gated"], GATED);
    botWithSkills(bot, ["open"]);
    const [gated, open] = listSkills(bot);
    expect(gated).toMatchObject({ name: "gated", enabled: true, disableModelInvocation: true });
    expect(open).toMatchObject({ name: "open", enabled: true });
    expect(open).not.toHaveProperty("disableModelInvocation");
  });

  it.skipIf(process.platform === "win32")("does not follow a link to the very same bytes", () => {
    const bot = botWithSkills("listing-linked", ["linked"], GATED);
    const file = join(workspaceDir(bot), "skills", "linked", "SKILL.md"), elsewhere = join(workspaceDir(bot), "elsewhere.md");
    writeFileSync(elsewhere, skillMd("linked", GATED));
    rmSync(file);
    symlinkSync(elsewhere, file);
    expect(listSkills(bot)[0]).toMatchObject({ enabled: false, warnings: [expect.stringContaining("changed after review")] });
    expect(listSkills(bot)[0]).not.toHaveProperty("disableModelInvocation");
    expect(readSkillFile(bot, "linked")).toBeNull();
  });

  it("reads no skill file under a name that is not a skill name", () => {
    const bot = botWithSkills("listing-names", ["real"]);
    expect(manifestReads(bot, () => expect(readSkillFile(bot, "../real")).toBeNull())).toBe(0);
  });
});
