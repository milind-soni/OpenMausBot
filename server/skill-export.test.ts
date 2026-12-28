import { describe, expect, it } from "vitest";

import { skillExport } from "./skill-export.ts";
import type { SkillListing } from "./skills.ts";
import type { BotRecord } from "./store.ts";

const bot = { id: "bot-1", name: "Reporter" } as BotRecord;

function listing(name: string): SkillListing {
  return {
    name, description: `${name} skill`, enabled: true, editable: true, source: "test",
    sha256: "", importedAt: "", warnings: [], skippedFiles: [],
  };
}

function skillMd(name: string): string {
  return `---\nname: ${name}\ndescription: ${name} skill\n---\n\nBody of ${name}.\n`;
}

describe("team export of a bot's skills", () => {
  it("skips a listed skill whose file can no longer be read, keeps the rest, and records why", () => {
    const host = {
      listBotSkills: () => [listing("good"), listing("ghost"), listing("also-good")],
      readBotSkillFile: (_bot: BotRecord, name: string) => name === "ghost" ? null : skillMd(name),
    };
    const result = skillExport(host).collectTeamSkills([bot], "all");
    expect(result).toMatchObject({ ok: true, all: true, skipped: [{ part: "skills[ghost]", reason: "skill_changed" }] });
    expect(result.ok ? [...(result.skillsByBot.get(bot.id) ?? [])].map((skill) => skill.name) : []).toEqual(["good", "also-good"]);
  });

  it("leaves skipped empty when every listed skill is readable", () => {
    const host = {
      listBotSkills: () => [listing("good")],
      readBotSkillFile: () => skillMd("good"),
    };
    const result = skillExport(host).collectTeamSkills([bot], "all");
    expect(result).toMatchObject({ ok: true, skipped: [] });
    expect(result.ok ? [...(result.skillsByBot.get(bot.id) ?? [])].map((skill) => skill.name) : []).toEqual(["good"]);
  });
});
