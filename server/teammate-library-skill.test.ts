import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { installLibrarySkill, libraryGrantFor, listLibrarySkills, setLibrarySkillEveryBot, setLibrarySkillOptOut, skillsLibraryRoot, unassignLibrarySkill } from "./skill-library.ts";
import { skillSwitchStillMatches, skillSwitchTarget } from "./skill-switch.ts";
import type { BotRecord } from "./store.ts";
import { teammateLibrarySkill, turnTeammateLibrarySkill } from "./teammate-library-skill.ts";

afterEach(() => {
  rmSync(skillsLibraryRoot(), { recursive: true, force: true });
  rmSync(join(DATA_DIR, "skill-state"), { recursive: true, force: true });
});

const skillMd = (name: string) => `---\nname: ${name}\ndescription: Writes ${name} the way this team does.\n---\n\n# ${name}\n\nDo it.\n`;
const add = (name: string, options: { approved?: boolean; source?: string; tags?: string[] } = {}) => {
  const installed = installLibrarySkill({ name, instructions: skillMd(name), source: options.source ?? "local-import", tags: options.tags, reviewState: options.approved === false ? "disabled" : "approved" });
  if ("error" in installed) throw new Error(installed.error);
};
const bot = (id: string, extra: Partial<BotRecord> = {}) => ({ id, name: id, section: "Operations", ...extra }) as BotRecord;
const has = (target: BotRecord, name: string) =>
  libraryGrantFor(target, target.assignedSkills ?? [])(listLibrarySkills().find((skill) => skill.name === name)!) !== null;

describe("a Chief switching library skills for a teammate", () => {
  it("offers only approved library skills, as switchable on or off", () => {
    add("brief");
    add("draft", { approved: false });
    add("recalled", { source: "learn:thread" });
    add("routine", { tags: ["workflow"] });
    const ada = bot("ada");
    expect(teammateLibrarySkill(ada, "brief", undefined)).toMatchObject({ kind: "library", enabled: false });
    expect(skillSwitchTarget("brief", "enable", teammateLibrarySkill(ada, "brief", undefined))).not.toHaveProperty("error");
    expect(skillSwitchTarget("brief", "delete", teammateLibrarySkill(ada, "brief", undefined))).toHaveProperty("error");
    // Not approved, learned for a narrower audience, a saved workflow, or not in the library at all: the bot's own switch rules decide.
    expect(teammateLibrarySkill(ada, "draft", undefined)).toBeUndefined();
    expect(teammateLibrarySkill(ada, "recalled", undefined)).toBeUndefined();
    expect(teammateLibrarySkill(ada, "routine", undefined)).toBeUndefined();
    expect(teammateLibrarySkill(ada, "made-up", undefined)).toBeUndefined();
    expect(skillSwitchTarget("made-up", "enable", teammateLibrarySkill(ada, "made-up", undefined))).toEqual({ error: 'no skill named "made-up"; copy the exact name from skills_list' });
    // A stand-in's skills live where the bot does.
    expect(teammateLibrarySkill(bot("standin", { home: { place: "p", placeName: "P", botId: "x" } }), "brief", undefined)).toBeUndefined();
  });

  it("lets a Chief toggle an approved learned skill only for its assigned teammate", () => {
    add("brief", { source: "learn:thread" });
    const ada = bot("ada", { assignedSkills: ["brief"] });
    const bea = bot("bea", { assignedSkills: ["brief"] });
    const fixed = { kind: "fixed", enabled: true, text: null } as const;
    const before = teammateLibrarySkill(ada, "brief", fixed);
    expect(skillSwitchTarget("brief", "disable", before)).not.toHaveProperty("error");
    expect(skillSwitchTarget("brief", "delete", before)).toHaveProperty("error");
    turnTeammateLibrarySkill(ada, "brief", false);
    expect([has(ada, "brief"), has(bea, "brief")]).toEqual([false, true]);
    expect(ada.assignedSkills).toEqual(["brief"]);
    const off = teammateLibrarySkill(ada, "brief", undefined);
    expect(skillSwitchTarget("brief", "enable", off)).not.toHaveProperty("error");
    turnTeammateLibrarySkill(ada, "brief", true);
    expect(has(ada, "brief")).toBe(true);
    expect(teammateLibrarySkill(bot("cy"), "brief", fixed)).toBe(fixed);
  });

  it("turns a skill on and off apart from the person's choices, and turning it back leaves nothing behind", () => {
    add("brief");
    add("standup");
    setLibrarySkillEveryBot("standup", true);
    const ada = bot("ada");
    const choices = join(DATA_DIR, "skill-state", "ada", "library-chief.json");

    turnTeammateLibrarySkill(ada, "brief", true);
    turnTeammateLibrarySkill(ada, "standup", false);
    expect([has(ada, "brief"), has(ada, "standup")]).toEqual([true, false]);
    expect(ada.assignedSkills).toBeUndefined();
    expect(JSON.parse(readFileSync(choices, "utf8"))).toEqual({ brief: true, standup: false });

    turnTeammateLibrarySkill(ada, "brief", false);
    turnTeammateLibrarySkill(ada, "standup", true);
    expect([has(ada, "brief"), has(ada, "standup")]).toEqual([false, true]);
    expect(JSON.parse(readFileSync(choices, "utf8"))).toEqual({});
    expect(existsSync(join(DATA_DIR, "skill-state", "ada", "library-opt-out.json"))).toBe(false);
  });

  it("lets a later choice by the person win over the Chief, and the Chief toggle it again under policy", () => {
    add("brief");
    const ada = bot("ada");
    turnTeammateLibrarySkill(ada, "brief", true);
    expect(teammateLibrarySkill(ada, "brief", undefined)).toMatchObject({ kind: "library", enabled: true });

    // The person takes it off this bot in its Skills settings: off, and the Chief's earlier choice is gone.
    setLibrarySkillOptOut("ada", "brief", true);
    expect(has(ada, "brief")).toBe(false);
    const optedOut = teammateLibrarySkill(ada, "brief", undefined);
    expect(optedOut).toMatchObject({ kind: "library", enabled: false });
    expect(skillSwitchTarget("brief", "enable", optedOut)).not.toHaveProperty("error");

    // The Chief turns it back on, overriding the opt-out; turning it back off restores the opt-out.
    turnTeammateLibrarySkill(ada, "brief", true);
    expect(has(ada, "brief")).toBe(true);
    turnTeammateLibrarySkill(ada, "brief", false);
    expect(has(ada, "brief")).toBe(false);
    expect(JSON.parse(readFileSync(join(DATA_DIR, "skill-state", "ada", "library-opt-out.json"), "utf8"))).toEqual(["brief"]);

    // The person assigns it: on, and the Chief can turn it off without replacing the assignment, then back on.
    const assigned = bot("bea", { assignedSkills: ["brief"] });
    const before = teammateLibrarySkill(assigned, "brief", { kind: "fixed", enabled: true, text: null });
    expect(before).toMatchObject({ kind: "library", enabled: true });
    expect(skillSwitchTarget("brief", "disable", before)).not.toHaveProperty("error");
    turnTeammateLibrarySkill(assigned, "brief", false);
    expect(has(assigned, "brief")).toBe(false);
    expect(assigned.assignedSkills).toEqual(["brief"]);
    turnTeammateLibrarySkill(assigned, "brief", true);
    expect(has(assigned, "brief")).toBe(true);
  });

  it("leaves the person's assignment and opt-out over a choice the Chief made before them", () => {
    add("brief");
    add("standup");
    mkdirSync(join(DATA_DIR, "skill-state", "ada"), { recursive: true });
    writeFileSync(join(DATA_DIR, "skill-state", "ada", "library-chief.json"), JSON.stringify({ brief: true, standup: false }));
    setLibrarySkillOptOut("ada", "brief", true);
    const ada = bot("ada", { assignedSkills: ["standup"] });
    expect([has(ada, "brief"), has(ada, "standup")]).toEqual([false, true]);
  });

  it("makes a card or Undo stale once the person changed the skill themselves", () => {
    add("brief");
    const ada = bot("ada");
    const asked = skillSwitchTarget("brief", "enable", teammateLibrarySkill(ada, "brief", undefined));
    if ("error" in asked) throw new Error(asked.error);
    expect(skillSwitchStillMatches("brief", "enable", teammateLibrarySkill(ada, "brief", undefined), asked.contentSha256)).toEqual({ ok: true });
    setLibrarySkillOptOut("ada", "brief", true);
    expect(skillSwitchStillMatches("brief", "enable", teammateLibrarySkill(ada, "brief", undefined), asked.contentSha256)).toHaveProperty("error");
  });

  it("lets the person unassign a skill the Chief turned off, and it stays off where every bot has it", () => {
    add("brief");
    setLibrarySkillEveryBot("brief", true);
    const ada = bot("ada", { assignedSkills: ["brief"] });
    turnTeammateLibrarySkill(ada, "brief", false);
    expect(unassignLibrarySkill(ada, "brief", ada.assignedSkills)).toEqual({ unassigned: true, assignedSkills: [] });
    expect(has(bot("ada", { assignedSkills: [] }), "brief")).toBe(false);
  });
});
