import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  applyPendingWorkspaceRestore, commitPendingWorkspaceRestore, createWorkspaceBackup,
  createWorkspaceBackupSnapshot, EXCLUDED, omittedFromWorkspaceBackup, stageWorkspaceBackup,
} from "./workspace-backup.ts";
import { forbiddenArchivePath } from "./workspace-backup-common.ts";
import { checkpointHistoryPath, excludedSymlinkTargetPath } from "./workspace-backup-policy.ts";

const PASSWORD = "correct horse battery staple";
const scratch: string[] = [];
const directory = () => { const path = mkdtempSync(join(tmpdir(), "omb-backup-checkpoints-")); scratch.push(path); return path; };
afterEach(() => {
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
  EXCLUDED.add("checkpoints");
});

const BOTS = [{ id: "bot", threadId: "t1", tasks: [{ threadId: "t1", title: "Plan" }] }];

function sourceWithCheckpoints(): string {
  const source = directory();
  writeFileSync(join(source, "bots.json"), JSON.stringify(BOTS));
  writeFileSync(join(source, "groups.json"), "[]");
  mkdirSync(join(source, "workspaces", "bot", "checkpoints"), { recursive: true });
  writeFileSync(join(source, "workspaces", "bot", "checkpoints", "notes.md"), "user notes named checkpoints");
  mkdirSync(join(source, "checkpoints", "bot", "abcd1234", "objects", "pack"), { recursive: true });
  writeFileSync(join(source, "checkpoints", "bot", "abcd1234", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(source, "checkpoints", "bot", "abcd1234", "objects", "pack", "pack-source.pack"), "source shadow git pack");
  return source;
}

function targetWithCheckpoints(): string {
  const target = directory();
  mkdirSync(join(target, "checkpoints", "local-bot", "9999"), { recursive: true });
  writeFileSync(join(target, "checkpoints", "local-bot", "9999", "HEAD"), "destination rewind history\n");
  return target;
}

async function olderBackup(source: string) {
  EXCLUDED.delete("checkpoints");
  try { return await createWorkspaceBackupSnapshot(source, { password: PASSWORD }); } finally { EXCLUDED.add("checkpoints"); }
}

async function restore(archive: string, target: string) {
  const staged = await stageWorkspaceBackup(target, archive, { password: PASSWORD });
  commitPendingWorkspaceRestore(target, staged.id);
  return applyPendingWorkspaceRestore(target);
}

describe("turn rewind history (checkpoints/) in a workspace backup", () => {
  it("matches only exact lowercase top-level checkpoints paths", () => {
    for (const path of ["checkpoints", "checkpoints/bot/abcd/HEAD", "checkpoints/bot/abcd/objects/pack/a.pack"]) {
      expect(checkpointHistoryPath(path), path).toBe(true);
    }
    for (const path of ["Checkpoints", "Checkpoints/notes.md", "checkpoints.json", "workspaces/bot/checkpoints/notes.md"]) {
      expect(checkpointHistoryPath(path), path).toBe(false);
    }
    expect(forbiddenArchivePath("checkpoints")).toBe(false);
    expect(forbiddenArchivePath("checkpoints/bot/abcd/HEAD")).toBe(false);
    expect(forbiddenArchivePath("Checkpoints")).toBe(true);
    expect(forbiddenArchivePath("Checkpoints/notes.md")).toBe(true);
    expect(forbiddenArchivePath("workspaces/bot/checkpoints/notes.md")).toBe(false);
    expect(excludedSymlinkTargetPath("checkpoints/bot/abcd/HEAD", false)).toBe(true);
    expect(excludedSymlinkTargetPath("Checkpoints/bot/abcd/HEAD", false)).toBe(true);
  });

  it("is excluded from full backups and Cloud sends, while user checkpoints folders inside bot workspaces stay backed up", async () => {
    expect(omittedFromWorkspaceBackup("checkpoints")).toBe(true);
    expect(omittedFromWorkspaceBackup("checkpoints/bot/abcd1234/HEAD")).toBe(true);
    expect(omittedFromWorkspaceBackup("workspaces/bot/checkpoints/notes.md")).toBe(false);

    const exported = await createWorkspaceBackup(sourceWithCheckpoints(), { password: PASSWORD });
    expect(exported.summary.files, "carries bots.json, groups.json and the bot workspace file only").toBe(3);
    expect(exported.summary.exclusions.some((note) => note.includes("checkpoints/"))).toBe(true);

    const target = targetWithCheckpoints();
    const result = await restore(exported.path, target);
    expect(result).toMatchObject({ restored: true });
    expect(JSON.parse(readFileSync(join(target, "bots.json"), "utf8"))).toEqual(BOTS);
    expect(readFileSync(join(target, "workspaces", "bot", "checkpoints", "notes.md"), "utf8")).toBe("user notes named checkpoints");
    expect(readFileSync(join(target, "checkpoints", "local-bot", "9999", "HEAD"), "utf8"), "destination rewind history stays intact").toBe("destination rewind history\n");
    expect(existsSync(join(target, "checkpoints", "bot"))).toBe(false);
    expect(existsSync(join(result.safetyCopyPath!, "data", "checkpoints")), "kept in place, not moved aside").toBe(false);
  });

  it("restores a legacy backup that included checkpoints/ without installing them or replacing destination checkpoints", async () => {
    const exported = await olderBackup(sourceWithCheckpoints());
    expect(exported.summary.files, "legacy archive carries the two checkpoint files beside workspace files").toBe(5);

    const target = targetWithCheckpoints();
    const result = await restore(exported.path, target);
    expect(result).toMatchObject({ restored: true });
    expect(JSON.parse(readFileSync(join(target, "bots.json"), "utf8"))).toEqual(BOTS);
    expect(readFileSync(join(target, "workspaces", "bot", "checkpoints", "notes.md"), "utf8")).toBe("user notes named checkpoints");
    expect(readFileSync(join(target, "checkpoints", "local-bot", "9999", "HEAD"), "utf8")).toBe("destination rewind history\n");
    expect(existsSync(join(target, "checkpoints", "bot"))).toBe(false);
  });

  it("restores a legacy backup with checkpoints/ onto a destination that has no checkpoints directory", async () => {
    const exported = await olderBackup(sourceWithCheckpoints());
    const target = directory();
    expect(await restore(exported.path, target)).toMatchObject({ restored: true });
    expect(existsSync(join(target, "checkpoints"))).toBe(false);
    expect(readFileSync(join(target, "workspaces", "bot", "checkpoints", "notes.md"), "utf8")).toBe("user notes named checkpoints");
  });

  it.each(["checkpoints", "Checkpoints"])("accepts a restore journal written by an older release that moved %s/", async (name) => {
    const exported = await createWorkspaceBackup(sourceWithCheckpoints(), { password: PASSWORD });
    const target = targetWithCheckpoints();
    expect(await restore(exported.path, target)).toMatchObject({ restored: true });
    const journal = join(target, ".backups", "restore-journal.json");
    const kept = JSON.parse(readFileSync(journal, "utf8")) as { existing: string[]; incoming: string[] };
    writeFileSync(journal, JSON.stringify({
      ...kept,
      existing: [...kept.existing, name].sort(),
      incoming: [...kept.incoming, name].sort(),
    }));
    expect(applyPendingWorkspaceRestore(target)).toEqual({ restored: false });
  });

  it("rolls back a half-finished restore from an older release that recorded checkpoints/", () => {
    const id = "55555555-5555-4555-8555-555555555555";
    const target = directory();
    const stage = join(target, ".backups", id, "apply", "data");
    const saved = join(target, ".backups", `safety-${id}`, "data");
    mkdirSync(join(stage, "checkpoints"), { recursive: true });
    mkdirSync(join(saved, "checkpoints"), { recursive: true });
    mkdirSync(join(target, "checkpoints"), { recursive: true });
    writeFileSync(join(saved, "checkpoints", "HEAD"), "destination history\n");
    writeFileSync(join(target, "checkpoints", "HEAD"), "incoming history\n");
    rmSync(join(stage, "checkpoints"), { recursive: true, force: true });
    writeFileSync(join(target, ".backups", "restore-journal.json"), JSON.stringify({
      id, phase: "applying", existing: ["checkpoints"], incoming: ["checkpoints"],
    }));
    expect(applyPendingWorkspaceRestore(target)).toMatchObject({ restored: false, rolledBack: true });
    expect(readFileSync(join(target, "checkpoints", "HEAD"), "utf8")).toBe("destination history\n");
    expect(readFileSync(join(stage, "checkpoints", "HEAD"), "utf8")).toBe("incoming history\n");
  });
});
