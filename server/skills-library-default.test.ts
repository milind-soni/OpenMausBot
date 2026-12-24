import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppConfig } from "./config.ts";

// config.ts resolves DATA_DIR at import time; isolate before importing.
process.env.OMB_DATA_DIR = mkdtempSync(join(tmpdir(), "omb-skills-library-default-"));

const library = await import("./skill-library.ts");
const skills = await import("./skills.ts");
const { skillsSystemPrompt } = await import("./skills-index.ts");
const migration = await import("./skills-library-migration.ts");
const config = await import("./config.ts");
const { workspaceDir } = await import("./workspace.ts");

const SKILL = (name: string, body = "Do the thing.") =>
  `---\nname: ${name}\ndescription: Reviews a PR the way this team reviews PRs.\n---\n\n# ${name}\n\n${body}\n`;
const unique = (prefix: string) => `${prefix}-${Math.random().toString(36).slice(2, 10)}`;

describe("skills library default", () => {
  it("stays off when no config asks for it", () => {
    expect(library.skillsLibraryEnabled(config.parseStoredConfig({}))).toBe(false);
    expect(library.skillsLibraryEnabled(config.parseStoredConfig({ features: { browser: true } }))).toBe(false);
  });

  it("leaves every per-bot file exactly where a release without the library reads it while off", () => {
    const bot = unique("off-bot");
    const name = unique("off-skill");
    skills.installSkill(bot, "private:test", [{ path: "SKILL.md", content: SKILL(name) }]);
    skills.setSkillEnabled(bot, name, true);
    const before = skills.listSkills(bot);
    const file = skills.readSkillFile(bot, name);

    // The boot wiring only runs the sweep behind features.skillsLibrary.
    if (library.skillsLibraryEnabled({} as AppConfig)) {
      migration.runSkillsLibraryBootSweep({ bots: [{ id: bot }] });
    }

    expect(skills.listSkills(bot)).toEqual(before);
    expect(skills.readSkillFile(bot, name)).toBe(file);
    expect(existsSync(join(workspaceDir(bot), "skills", name, "SKILL.md"))).toBe(true);
    expect(library.readSkillLibraryIndex()[name]).toBeUndefined();
  });

  it("is one-way: after the sweep, a release without the library finds no per-bot skill", () => {
    const bot = unique("rollback-bot");
    const name = unique("rollback-skill");
    const instructions = SKILL(name, "Precious bytes.");
    skills.installSkill(bot, "private:test", [{ path: "SKILL.md", content: instructions }]);
    skills.setSkillEnabled(bot, name, true);

    migration.runSkillsLibraryBootSweep({ bots: [{ id: bot }], patch: () => {} });

    expect(skills.listSkills(bot)).toEqual([]);
    expect(existsSync(join(workspaceDir(bot), "skills", name))).toBe(false);
    expect(library.readLibrarySkillFile(name)).toBe(instructions);
    expect(readFileSync(join(library.skillsLibraryRoot(), "archive", bot, name, "SKILL.md"), "utf8")).toBe(instructions);
  });

  it("is not clean to switch off after a sweep: the bot has no private copy to fall back to", () => {
    const bot = unique("switch-off-bot");
    const name = unique("switch-off-skill");
    skills.installSkill(bot, "private:test", [{ path: "SKILL.md", content: SKILL(name) }]);
    skills.setSkillEnabled(bot, name, true);

    migration.runSkillsLibraryBootSweep({ bots: [{ id: bot }], patch: () => {} });

    expect(skills.resolveBotSkills({ id: bot }, undefined)).toEqual([]);
    expect(skills.resolveBotSkills({ id: bot }, [name]).map((skill) => skill.name)).toEqual([name]);
    expect(existsSync(join(workspaceDir(bot), "skills", name))).toBe(false);
  });
});

describe("skills library contract", () => {
  it("gives every assigned bot one review state and one hash, including tamper and update", () => {
    const botA = unique("review-a");
    const botB = unique("review-b");
    const name = unique("review-skill");
    const first = SKILL(name, "First revision.");
    const installed = library.installLibrarySkill({ name, instructions: first, source: "lib", reviewState: "approved" });
    expect("error" in installed).toBe(false);
    if ("error" in installed) return;

    for (const bot of [botA, botB]) {
      const [skill] = skills.resolveBotSkills({ id: bot }, [name]);
      expect(skill).toMatchObject({ name, enabled: true, sha256: installed.sha256 });
    }

    writeFileSync(join(library.skillsLibraryRoot(), "skills", name, "SKILL.md"), SKILL(name, "Tampered."), { mode: 0o600 });
    for (const bot of [botA, botB]) {
      const [skill] = skills.resolveBotSkills({ id: bot }, [name]);
      expect(skill).toMatchObject({ name, enabled: false });
      expect(skill!.warnings).toContain("stored skill files changed after review — enablement is blocked");
      expect(skillsSystemPrompt({ id: bot }, [name])).toBe("");
    }

    writeFileSync(join(library.skillsLibraryRoot(), "skills", name, "SKILL.md"), first, { mode: 0o600 });
    const second = SKILL(name, "Second revision.");
    const updated = library.updateLibrarySkill({ name, instructions: second, expectSha256: installed.sha256 });
    expect("error" in updated || "stale" in updated).toBe(false);
    if ("error" in updated || "stale" in updated) return;
    for (const bot of [botA, botB]) {
      expect(skills.resolveBotSkills({ id: bot }, [name])[0]).toMatchObject({ name, enabled: true, sha256: updated.sha256 });
    }
    expect(updated.sha256).not.toBe(installed.sha256);

    expect(library.setLibrarySkillReviewState(name, "disabled")).toMatchObject({ enabled: false });
    for (const bot of [botA, botB]) expect(skills.resolveBotSkills({ id: bot }, [name])[0]).toMatchObject({ name, enabled: false });
  });

  it("reaches a bot made later through everyBot, lets one bot opt out, and lets an assignment override it", () => {
    const name = unique("every-bot");
    const later = unique("later");
    const optedOut = unique("opt-out");
    const untouched = unique("untouched");
    expect(library.installLibrarySkill({ name, instructions: SKILL(name), source: "lib", reviewState: "approved" })).not.toHaveProperty("error");
    expect(library.setLibrarySkillEveryBot(name, true)).toMatchObject({ everyBot: true });
    try {
      expect(skills.resolveBotSkills({ id: later }, []).map((skill) => skill.name)).toContain(name);

      library.setLibrarySkillOptOut(optedOut, name, true);
      expect(skills.resolveBotSkills({ id: optedOut }, []).map((skill) => skill.name)).not.toContain(name);
      expect(skills.resolveBotSkills({ id: untouched }, []).map((skill) => skill.name)).toContain(name);
      expect(skills.listBotSkillsWithOrigin({ id: optedOut }, []).library.map((skill) => skill.name)).toContain(name);

      expect(skills.resolveBotSkills({ id: optedOut }, [name]).map((skill) => skill.name)).toContain(name);

      expect(library.setLibrarySkillEveryBot(name, false)).toMatchObject({ everyBot: false });
      expect(skills.resolveBotSkills({ id: later }, []).map((skill) => skill.name)).not.toContain(name);
      expect(skills.listBotSkillsWithOrigin({ id: later }, []).library.map((skill) => skill.name)).toContain(name);
    } finally {
      library.setLibrarySkillOptOut(optedOut, name, false);
      library.setLibrarySkillEveryBot(name, false);
    }
  });

  it("keeps a private skill in front of an enabled library skill of the same name, even while the private one is off", () => {
    const bot = unique("private-wins");
    const name = unique("shadowed");
    skills.installSkill(bot, "private:test", [{ path: "SKILL.md", content: SKILL(name, "Private copy.") }]);
    expect(library.installLibrarySkill({ name, instructions: SKILL(name, "Library copy."), source: "lib", reviewState: "approved" })).not.toHaveProperty("error");
    library.setLibrarySkillEveryBot(name, true);
    try {
      const resolved = skills.resolveBotSkills({ id: bot }, [name]);
      expect(resolved).toHaveLength(1);
      expect(resolved[0]).toMatchObject({ name, enabled: false, source: "private:test" });
      expect(skillsSystemPrompt({ id: bot }, [name])).toBe("");
      expect(skills.listBotSkillsWithOrigin({ id: bot }, [name]).library.map((skill) => skill.name)).not.toContain(name);
    } finally {
      library.setLibrarySkillEveryBot(name, false);
    }
  });

  it("assigns a library skill without writing a copy into the bot's workspace", () => {
    const bot = unique("no-copy");
    const name = unique("assigned-only");
    expect(library.installLibrarySkill({ name, instructions: SKILL(name), source: "lib", reviewState: "approved" })).not.toHaveProperty("error");

    expect(skills.resolveBotSkills({ id: bot }, [name]).map((skill) => skill.name)).toEqual([name]);
    expect(skills.listSkills(bot)).toEqual([]);
    expect(existsSync(join(workspaceDir(bot), "skills", name))).toBe(false);
    expect(skillsSystemPrompt({ id: bot }, [name])).toContain(
      JSON.stringify(join(library.skillsLibraryRoot(), "skills", name, "SKILL.md")),
    );
  });
});

describe("skills library boot sweep", () => {
  it("migrates each copy once across repeated boots and leaves no pending assignments", () => {
    const botA = unique("boot-a");
    const botB = unique("boot-b");
    const shared = unique("boot-shared");
    const own = unique("boot-own");
    for (const bot of [botA, botB]) {
      skills.installSkill(bot, "private:test", [{ path: "SKILL.md", content: SKILL(shared) }]);
      skills.setSkillEnabled(bot, shared, true);
    }
    skills.installSkill(botA, "private:test", [{ path: "SKILL.md", content: SKILL(own) }]);
    skills.setSkillEnabled(botA, own, true);

    const bots = [
      { id: botA, assignedSkills: undefined as string[] | undefined },
      { id: botB, assignedSkills: undefined as string[] | undefined },
    ];
    const patched: Array<[string, string[]]> = [];
    const first = migration.runSkillsLibraryBootSweep({
      bots,
      patch: (botId, assignedSkills) => {
        patched.push([botId, assignedSkills]);
        const bot = bots.find((entry) => entry.id === botId)!;
        bot.assignedSkills = assignedSkills;
      },
    });
    expect(first.assignments).toEqual({ [botA]: [own, shared].sort(), [botB]: [shared] });
    expect(patched).toEqual(expect.arrayContaining([[botA, [own, shared].sort()], [botB, [shared]]]));
    expect(migration.readPendingAssignments()).toEqual({});
    expect(skills.listSkills(botA)).toEqual([]);
    expect(skills.listSkills(botB)).toEqual([]);
    expect(readdirSync(join(library.skillsLibraryRoot(), "archive", botA)).sort()).toEqual([own, shared].sort());
    expect(readdirSync(join(library.skillsLibraryRoot(), "archive", botB))).toEqual([shared]);
    const indexAfterFirst = JSON.stringify(library.readSkillLibraryIndex());

    const second = migration.runSkillsLibraryBootSweep({
      bots,
      patch: (botId, assignedSkills) => {
        patched.push([botId, assignedSkills]);
      },
    });
    expect(second.outcomes).toEqual([]);
    expect(second.assignments).toEqual({});
    expect(patched).toHaveLength(2);
    expect(JSON.stringify(library.readSkillLibraryIndex())).toBe(indexAfterFirst);
    expect(readdirSync(join(library.skillsLibraryRoot(), "archive", botA)).sort()).toEqual([own, shared].sort());
  });

  it("keeps the private copy when the library entry changed after review", () => {
    const bot = unique("tampered-bot");
    const name = unique("tampered-library");
    const instructions = SKILL(name);
    expect(library.installLibrarySkill({ name, instructions, source: "lib", reviewState: "approved" })).not.toHaveProperty("error");
    writeFileSync(join(library.skillsLibraryRoot(), "skills", name, "SKILL.md"), SKILL(name, "Changed in the library."), { mode: 0o600 });
    skills.installSkill(bot, "private:test", [{ path: "SKILL.md", content: instructions }]);
    skills.setSkillEnabled(bot, name, true);

    const report = migration.migrateBotSkillsToLibrary(bot);

    expect(report.outcomes).toEqual([expect.objectContaining({
      botId: bot,
      name,
      outcome: "skipped",
      detail: expect.stringContaining("changed after review"),
    })]);
    expect(report.assignments[bot]).toBeUndefined();
    expect(skills.listSkills(bot)).toEqual([expect.objectContaining({ name, enabled: true })]);
    expect(skills.readSkillFile(bot, name)).toBe(instructions);
    expect(existsSync(join(workspaceDir(bot), "skills", name, "SKILL.md"))).toBe(true);
  });
});

