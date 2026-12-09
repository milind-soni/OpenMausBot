import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { applyPendingWorkspaceRestore, commitPendingWorkspaceRestore, createWorkspaceBackup, EXCLUDED, omittedFromWorkspaceBackup, stageWorkspaceBackup } from "./workspace-backup.ts";
import { threadRowsFile } from "./workspace-backup-policy.ts";

const PASSWORD = "correct horse battery staple";
const ROWS = ["registry.db", "registry.db-wal", "registry.db-shm"];
const scratch: string[] = [];
const directory = () => { const path = mkdtempSync(join(tmpdir(), "omb-backup-thread-rows-")); scratch.push(path); return path; };
afterEach(() => {
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
  for (const name of ROWS) EXCLUDED.add(name);
});

/** A backup made by a release before stage (b), whose exclusion list did not name the thread rows. */
async function olderBackup(source: string) {
  for (const name of ROWS) EXCLUDED.delete(name);
  try { return await createWorkspaceBackup(source, { password: PASSWORD }); } finally { for (const name of ROWS) EXCLUDED.add(name); }
}

const BOTS = [{ id: "bot", threadId: "t1", tasks: [{ threadId: "t1", title: "Plan" }] }];

/** A folder a later release used: its threads inline in bots.json, and the database it kept beside them. */
function folderWithRows(): string {
  const source = directory();
  writeFileSync(join(source, "bots.json"), JSON.stringify(BOTS));
  writeFileSync(join(source, "groups.json"), "[]");
  writeFileSync(join(source, "registry.db"), "rows a later release wrote");
  writeFileSync(join(source, "registry.db-wal"), "its log");
  return source;
}

async function restore(archive: string, target: string) {
  const staged = await stageWorkspaceBackup(target, archive, { password: PASSWORD });
  commitPendingWorkspaceRestore(target, staged.id);
  return applyPendingWorkspaceRestore(target);
}

describe("a later release's thread database (registry.db) in a workspace backup", () => {
  it("is named by the top folder entry of a path only", () => {
    for (const name of ["registry.db", "registry.db-wal", "registry.db-shm", "REGISTRY.DB", "registry.db/sub/x"]) expect(threadRowsFile(name), name).toBe(true);
    for (const name of ["workspaces/bot/registry.db", "registry.db.bak", "registry.json"]) expect(threadRowsFile(name), name).toBe(false);
  });

  it("is restored without it, and the folder's own copy does not stay beside the restored threads", async () => {
    const exported = await olderBackup(folderWithRows());
    const target = directory();
    writeFileSync(join(target, "registry.db"), "rows of the folder being replaced");
    const result = await restore(exported.path, target);
    expect(result).toMatchObject({ restored: true });
    expect(JSON.parse(readFileSync(join(target, "bots.json"), "utf8"))).toEqual(BOTS);
    for (const name of ["registry.db", "registry.db-wal"]) expect(existsSync(join(target, name)), name).toBe(false);
    expect(readFileSync(join(result.safetyCopyPath!, "data", "registry.db"), "utf8")).toBe("rows of the folder being replaced");
  });

  it("never installs a registry.db that is a folder, nor anything inside it", async () => {
    const source = directory();
    writeFileSync(join(source, "bots.json"), JSON.stringify(BOTS));
    mkdirSync(join(source, "registry.db", "sub"), { recursive: true });
    writeFileSync(join(source, "registry.db", "sub", "x"), "child");
    const exported = await olderBackup(source);
    const target = directory();
    expect(await restore(exported.path, target)).toMatchObject({ restored: true });
    expect(existsSync(join(target, "registry.db"))).toBe(false);
  });

  it("still restores once a release leaves registry.db out of its backups (as stage b of the thread rows does)", async () => {
    // Made by an older release, which carries the file raw; restored by this one, whose exclusion list names it.
    const exported = await olderBackup(folderWithRows());
    const target = directory();
    writeFileSync(join(target, "registry.db"), "rows of the folder being replaced");
    const result = await restore(exported.path, target);
    expect(result, "the validator lets the entries through instead of refusing the archive").toMatchObject({ restored: true });
    expect(existsSync(join(target, "registry.db")), "an excluded name is normally kept in place; this one is dropped").toBe(false);
    expect(readFileSync(join(result.safetyCopyPath!, "data", "registry.db"), "utf8")).toBe("rows of the folder being replaced");
  });

  it("is never carried by a backup this release makes, nor are the registry's copies; a restore moves the destination's own aside", async () => {
    const source = folderWithRows();
    const copies = ["registry.generation", "bots.before-rows.json", "groups.before-rows.json", "bots.json.unaccepted-2026", "groups.json.unaccepted-2026", "registry.db.damaged-2026"];
    for (const name of copies) writeFileSync(join(source, name), "a private thread inline");
    mkdirSync(join(source, "registry-backups"));
    writeFileSync(join(source, "registry-backups", "registry-2026-12-05.db"), "an older copy");
    for (const name of [...ROWS, ...copies, "registry-backups/registry-2026-12-05.db"]) expect(omittedFromWorkspaceBackup(name), name).toBe(true);
    const exported = await createWorkspaceBackup(source, { password: PASSWORD });
    const target = directory();
    for (const name of ["registry.db", "registry.generation", "bots.before-rows.json"]) writeFileSync(join(target, name), `the destination's ${name}`);
    const result = await restore(exported.path, target);
    expect(result).toMatchObject({ restored: true });
    expect(JSON.parse(readFileSync(join(target, "bots.json"), "utf8"))).toEqual(BOTS);
    for (const name of [...ROWS, ...copies, "registry-backups"]) expect(existsSync(join(target, name)), name).toBe(false);
    for (const name of ["registry.db", "registry.generation", "bots.before-rows.json"]) expect(readFileSync(join(result.safetyCopyPath!, "data", name), "utf8")).toBe(`the destination's ${name}`);
  });
});
