import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { installLibrarySkill, librarySkillDirectory, listLibrarySkills, offeredLibrarySkills, readSkillLibraryIndex, retireLibrarySkill } from "./skill-library.ts";
import {
  curatorPassDue, curatorStatus, recordSkillUse, recordSkillUses, renameSkillUsage, restoreSkill, rollbackLastPass, runCuratorPass, setSkillPinned, skillsUsedByTools, skillUsageFor,
} from "./skill-curator.ts";

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.now() + DAY;

function library(...names: string[]): string {
  const root = join(mkdtempSync(join(tmpdir(), "omb-curator-")), "skills-library");
  for (const name of names) {
    const installed = installLibrarySkill({ name, instructions: `---\nname: ${name}\ndescription: ${name} skill\n---\nDo ${name}.`, source: "test", reviewState: "approved", root });
    if ("error" in installed) throw new Error(installed.error);
  }
  return root;
}

describe("skill curator", () => {
  it("counts uses with the bot and time", () => {
    const root = library("alpha");
    recordSkillUse("alpha", "bot-1", T0, root);
    recordSkillUse("alpha", "bot-2", T0 + 5, root);
    expect(skillUsageFor(root).alpha).toEqual({ uses: 2, lastUsedAt: T0 + 5, lastBotId: "bot-2", state: "active", pinned: false });
  });

  it("records a turn's uses in one write", () => {
    const root = library("alpha", "beta");
    recordSkillUses([{ name: "alpha", botId: "bot-1" }, { name: "beta", botId: "bot-2" }, { name: "../x", botId: "bot-1" }], T0, root);
    expect(skillUsageFor(root)).toMatchObject({ alpha: { uses: 1, lastBotId: "bot-1" }, beta: { uses: 1, lastBotId: "bot-2" } });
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

  it("seeds first, then marks stale at 14 days and archives at 30 without moving or deleting", () => {
    const root = library("alpha", "beta");
    runCuratorPass(T0, root);
    recordSkillUse("beta", "bot-1", T0 + 10 * DAY, root);

    const stale = runCuratorPass(T0 + 15 * DAY, root);
    expect(stale).toMatchObject({ markedStale: 1, archived: 0 });
    expect(skillUsageFor(root).alpha!.state).toBe("stale");
    expect(skillUsageFor(root).beta!.state).toBe("active");

    const archived = runCuratorPass(T0 + 31 * DAY, root);
    expect(archived).toMatchObject({ archived: 1 });
    expect(offeredLibrarySkills(root).map((skill) => skill.name)).toEqual(["beta"]);
    expect(existsSync(join(root, "archive", "curator"))).toBe(false);
    expect(curatorStatus(root).archived.map((skill) => skill.name)).toEqual(["alpha"]);
    expect(readdirSync(join(root, "curator-backups")).length).toBeGreaterThan(0);
  });

  it("leaves every archived skill where the previous release, which ignores usage.json, still finds it", () => {
    const root = library("alpha", "beta");
    runCuratorPass(T0, root);
    runCuratorPass(T0 + 31 * DAY, root);
    expect(curatorStatus(root).archived.map((skill) => skill.name)).toEqual(["alpha", "beta"]);
    expect(Object.keys(readSkillLibraryIndex(root)).sort()).toEqual(["alpha", "beta"]);
    expect(listLibrarySkills(root).map((skill) => skill.name).sort()).toEqual(["alpha", "beta"]);
    for (const name of ["alpha", "beta"]) expect(existsSync(join(librarySkillDirectory(root, name), "SKILL.md"))).toBe(true);
  });

  it("never archives a skill installed less than 30 days ago, even one never used", () => {
    const root = library("alpha");
    expect(runCuratorPass(Date.now() - 40 * DAY, root)).toMatchObject({ seeded: 1 });
    expect(runCuratorPass(Date.now() + 10 * DAY, root)).toMatchObject({ archived: 0, markedStale: 0 });
  });

  it("skips pinned skills", () => {
    const root = library("alpha");
    runCuratorPass(T0, root);
    expect(setSkillPinned("alpha", true, T0, root)).toEqual({ ok: true });
    runCuratorPass(T0 + 40 * DAY, root);
    expect(readSkillLibraryIndex(root).alpha).toBeDefined();
    expect(skillUsageFor(root).alpha).toMatchObject({ state: "active", pinned: true });
  });

  it("restores an archived skill and restarts its clock", () => {
    const root = library("alpha");
    runCuratorPass(T0, root);
    runCuratorPass(T0 + 31 * DAY, root);
    expect(restoreSkill("alpha", T0 + 32 * DAY, root)).toEqual({ ok: true });
    expect(readSkillLibraryIndex(root).alpha?.reviewState).toBe("approved");
    expect(offeredLibrarySkills(root).map((skill) => skill.name)).toEqual(["alpha"]);
    expect(skillUsageFor(root).alpha!.state).toBe("active");
    runCuratorPass(T0 + 40 * DAY, root);
    expect(skillUsageFor(root).alpha!.state).toBe("active");
    expect(restoreSkill("alpha", T0 + 41 * DAY, root)).toHaveProperty("error");
  });

  it("keeps an archived skill when a new one is offered under its name, and starts a reinstall on a fresh record", () => {
    const root = library("alpha");
    recordSkillUse("alpha", "bot-1", T0, root);
    runCuratorPass(T0, root);
    runCuratorPass(T0 + 31 * DAY, root);
    expect(installLibrarySkill({ name: "alpha", instructions: "---\nname: alpha\ndescription: new\n---\nNew.", source: "test", root })).toHaveProperty("error");
    expect(curatorStatus(root).archived.map((skill) => skill.name)).toEqual(["alpha"]);

    expect(retireLibrarySkill("alpha", readSkillLibraryIndex(root).alpha!.sha256, root)).toEqual({ retired: true });
    installLibrarySkill({ name: "alpha", instructions: "---\nname: alpha\ndescription: new\n---\nNew.", source: "test", reviewState: "approved", root });
    expect(runCuratorPass(T0 + 32 * DAY, root)).toMatchObject({ seeded: 1, archived: 0 });
    expect(skillUsageFor(root).alpha).toMatchObject({ uses: 0, state: "active" });
    expect(runCuratorPass(T0 + 40 * DAY, root)).toMatchObject({ archived: 0 });
  });

  it("rolls back the last pass once: archived skills come back and stale ones are active again", () => {
    const root = library("alpha", "beta");
    runCuratorPass(T0, root);
    recordSkillUse("beta", "bot-1", T0 + 16 * DAY, root);
    runCuratorPass(T0 + 31 * DAY, root);
    expect(skillUsageFor(root).alpha!.state).toBe("archived");
    expect(skillUsageFor(root).beta!.state).toBe("stale");
    expect(curatorStatus(root).canRollBack).toBe(true);

    expect(rollbackLastPass(T0 + 32 * DAY, root)).toEqual({ restored: 1, reset: 2, errors: [] });
    expect(offeredLibrarySkills(root).map((skill) => skill.name)).toEqual(["alpha", "beta"]);
    expect(skillUsageFor(root).alpha!.state).toBe("active");
    expect(skillUsageFor(root).beta!.state).toBe("active");
    expect(curatorStatus(root).canRollBack).toBe(false);
    expect(rollbackLastPass(T0 + 33 * DAY, root)).toEqual({ restored: 0, reset: 0, errors: [] });
  });

  it("keeps the count across a rename", () => {
    const root = library("alpha");
    recordSkillUse("alpha", "bot-1", T0, root);
    renameSkillUsage("alpha", "alpha-two", root);
    expect(skillUsageFor(root)).toEqual({ "alpha-two": { uses: 1, lastUsedAt: T0, lastBotId: "bot-1", state: "active", pinned: false } });
  });

  it("is due only when on, idle for two hours, and the interval has passed", () => {
    const root = library("alpha");
    const deps = (over: Partial<Parameters<typeof curatorPassDue>[0]>) => ({
      enabled: () => true, everyDays: () => 7, lastActivityAt: () => T0, busy: () => false, root, now: () => T0 + 3 * 60 * 60 * 1000, log: () => {}, ...over,
    });
    expect(curatorPassDue(deps({}))).toBe(true);
    expect(curatorPassDue(deps({ enabled: () => false }))).toBe(false);
    expect(curatorPassDue(deps({ lastActivityAt: () => T0 + 2 * 60 * 60 * 1000 }))).toBe(false);
    runCuratorPass(T0, root);
    expect(curatorPassDue(deps({}))).toBe(false);
    expect(curatorPassDue(deps({ now: () => T0 + 8 * DAY }))).toBe(true);
  });
});
