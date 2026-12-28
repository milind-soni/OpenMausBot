import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { orphanArchiveRoot, orphanRecoveryRoot } from "../../skill-orphans.ts";
import { context, dataFolder, manifest, NOW } from "../../testing/doctor-folders.ts";
import { runDoctor } from "../run.ts";
import { orphanSkillsCheck } from "./orphan-skills.ts";

const SKILL = (name: string) =>
  `---\nname: ${name}\ndescription: Doctor test skill.\n---\n\n# ${name}\n`;

describe("orphan-skills check", () => {
  it("is ok when every skill directory matches the manifest", () => {
    const data = dataFolder();
    const skillDir = join(data, "workspaces", "bot-1", "skills", "clean-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), SKILL("clean-skill"));
    mkdirSync(join(data, "skill-state", "bot-1"), { recursive: true });
    writeFileSync(
      join(data, "skill-state", "bot-1", "skills.json"),
      JSON.stringify({
        "clean-skill": {
          description: "Doctor test skill.",
          enabled: true,
          source: "test",
          sha256: "a".repeat(64),
          importedAt: "2026-01-01T00:00:00.000Z",
          warnings: [],
          skippedFiles: [],
        },
      }),
    );

    expect(orphanSkillsCheck().check(context(data)).status).toBe("ok");
  });

  it("reports orphans without moving them during startup doctor, and quarantines them only on explicit command --fix", () => {
    const data = dataFolder();
    const skillsRoot = join(data, "workspaces", "bot-1", "skills");
    const trackedDir = join(skillsRoot, "tracked-skill");
    const orphanDir = join(skillsRoot, "stray-skill");
    const external = join(data, "outside-user-folder");
    mkdirSync(trackedDir, { recursive: true });
    mkdirSync(orphanDir, { recursive: true });
    mkdirSync(external, { recursive: true });
    writeFileSync(join(trackedDir, "SKILL.md"), SKILL("tracked-skill"));
    writeFileSync(join(orphanDir, "SKILL.md"), SKILL("stray-skill"));
    writeFileSync(join(external, "important.txt"), "keep me");

    const badLink = join(skillsRoot, "bad-link");
    symlinkSync(external, badLink, process.platform === "win32" ? "junction" : "dir");

    mkdirSync(join(data, "skill-state", "bot-1"), { recursive: true });
    writeFileSync(
      join(data, "skill-state", "bot-1", "skills.json"),
      JSON.stringify({
        "tracked-skill": {
          description: "Doctor test skill.",
          enabled: true,
          source: "test",
          sha256: "b".repeat(64),
          importedAt: "2026-01-01T00:00:00.000Z",
          warnings: [],
          skippedFiles: [],
        },
      }),
    );

    // Startup doctor (`mode: "start", fix: true`) must NOT silently quarantine or trigger prune on user orphan folders.
    const startFinding = orphanSkillsCheck().check(context(data, { mode: "start" }));
    expect(startFinding).toMatchObject({
      status: "problem",
      fixable: false,
      instruction: expect.stringContaining("doctor --data --fix"),
      summary: expect.stringContaining("2 orphaned skill folders"),
    });

    const startReport = runDoctor({
      dataDir: data,
      version: "9.9.9",
      mode: "start",
      fix: true,
      now: () => NOW,
      checks: [orphanSkillsCheck()],
    });
    expect(startReport.checks[0]).toMatchObject({
      status: "problem",
      fixable: false,
    });
    expect(existsSync(join(orphanDir, "SKILL.md"))).toBe(true);
    expect(existsSync(badLink)).toBe(true);

    // Explicit CLI doctor (`mode: "command", fix: true`) moves real orphans into backup and unlinks unsafe symlinks.
    const commandFinding = orphanSkillsCheck().check(context(data, { mode: "command" }));
    expect(commandFinding).toMatchObject({
      status: "problem",
      fixable: true,
    });

    const leftoverStaging = join(orphanRecoveryRoot("bot-1", data), "interrupted-skill-abc");
    mkdirSync(leftoverStaging, { recursive: true });
    writeFileSync(join(leftoverStaging, "SKILL.md"), SKILL("interrupted-skill"));

    const report = runDoctor({
      dataDir: data,
      version: "9.9.9",
      mode: "command",
      fix: true,
      now: () => NOW,
      checks: [orphanSkillsCheck()],
    });
    expect(report.checks[0]).toMatchObject({
      status: "fixed",
      repaired: true,
      fixed: "Archived 1 into doctor-backups/orphan-skills and removed 1 unsafe symlink and promoted 1 staged recovery folder.",
    });

    expect(existsSync(orphanDir)).toBe(false);
    expect(existsSync(badLink)).toBe(false);
    expect(existsSync(leftoverStaging)).toBe(false);
    expect(existsSync(join(trackedDir, "SKILL.md"))).toBe(true);
    expect(readFileSync(join(external, "important.txt"), "utf8")).toBe("keep me");

    // Archived orphans live in non-pruned doctor-backups/orphan-skills/<botId>/, not the expiring run folder.
    const archiveEntries = readdirSync(orphanArchiveRoot("bot-1", data)).sort();
    expect(archiveEntries.some((entry) => entry.startsWith("stray-skill."))).toBe(true);
    expect(archiveEntries.some((entry) => entry.startsWith("interrupted-skill-abc.staged."))).toBe(true);
    const archivedStray = archiveEntries.find((entry) => entry.startsWith("stray-skill."))!;
    expect(readFileSync(join(orphanArchiveRoot("bot-1", data), archivedStray, "SKILL.md"), "utf8")).toContain("name: stray-skill");

    expect(report.backup).toBeTruthy();
    const backupEntries = manifest(report.backup!).entries;
    expect(backupEntries).toHaveLength(2);
    expect(backupEntries.some((entry) => entry.action.includes("target:") && entry.action.includes("outside-user-folder"))).toBe(true);
  });

  it("detects and promotes leftover staged recovery folders even when no workspace orphans remain", () => {
    const data = dataFolder();
    const leftover = join(orphanRecoveryRoot("bot-2", data), "stuck-skill-xyz");
    mkdirSync(leftover, { recursive: true });
    writeFileSync(join(leftover, "SKILL.md"), SKILL("stuck-skill"));

    const startFinding = orphanSkillsCheck().check(context(data, { mode: "start" }));
    expect(startFinding).toMatchObject({
      status: "problem",
      fixable: false,
      summary: expect.stringContaining("1 staged recovery folder"),
    });
    expect(existsSync(leftover)).toBe(true);

    const report = runDoctor({
      dataDir: data,
      version: "9.9.9",
      mode: "command",
      fix: true,
      now: () => NOW,
      checks: [orphanSkillsCheck()],
    });
    expect(report.checks[0]).toMatchObject({
      status: "fixed",
      repaired: true,
      fixed: "Promoted 1 staged recovery folder.",
    });
    expect(existsSync(leftover)).toBe(false);
    const archived = readdirSync(orphanArchiveRoot("bot-2", data));
    expect(archived.some((entry) => entry.startsWith("stuck-skill-xyz.staged."))).toBe(true);
    expect(orphanSkillsCheck().check(context(data, { mode: "command" })).status).toBe("ok");

    // If orphan-skills archive target is blocked by a non-directory, doctor reports the promotion failure instead of succeeding silently.
    const blockedData = dataFolder();
    const blockedLeftover = join(orphanRecoveryRoot("bot-3", blockedData), "blocked-skill-1");
    mkdirSync(blockedLeftover, { recursive: true });
    writeFileSync(join(blockedLeftover, "SKILL.md"), SKILL("blocked-skill"));
    writeFileSync(join(blockedData, "doctor-backups", "orphan-skills"), "not-a-directory");
    const failedReport = runDoctor({
      dataDir: blockedData,
      version: "9.9.9",
      mode: "command",
      fix: true,
      now: () => NOW,
      checks: [orphanSkillsCheck()],
    });
    expect(failedReport.checks[0]).toMatchObject({
      status: "failed",
      summary: expect.stringContaining("bot-3/blocked-skill-1"),
    });
  });
});
