import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commitPendingWorkspaceRestore, createWorkspaceBackup, createWorkspaceBackupSnapshot, readPendingWorkspaceRestoreMetadata, stageWorkspaceBackup } from "./workspace-backup.ts";
import { startPendingWorkspaceRestore } from "./workspace-restore-attempts.ts";

vi.mock("node:crypto", async (original) => (await import("./testing/memo-scrypt.ts")).memoScrypt(await original()));

const disk = vi.hoisted(() => ({ synced: new Set<string>(), sizes: new Map<string, number>(), syncs: 0, beforeJournal: null as Set<string> | null }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const counted = {
    fsyncSync(fd: number) {
      fs.fsyncSync(fd);
      disk.syncs++;
      const { ino, size } = fs.fstatSync(fd, { bigint: true });
      disk.synced.add(String(ino));
      disk.sizes.set(String(ino), Number(size));
    },
    renameSync(from: import("node:fs").PathLike, to: import("node:fs").PathLike) {
      if (String(to).endsWith("restore-journal.json")) disk.beforeJournal ??= new Set(disk.synced);
      fs.renameSync(from, to);
    },
  };
  return { ...fs, ...counted, default: { ...fs, ...counted } };
});

const PASSWORD = "correct horse battery staple";
const scratch: string[] = [];
const directory = () => { const path = mkdtempSync(join(tmpdir(), "omb-restore-trial-")); scratch.push(path); return path; };
const watchDisk = () => { disk.synced.clear(); disk.sizes.clear(); disk.syncs = 0; disk.beforeJournal = null; };
beforeEach(watchDisk);
afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }); });

const FOLDER = join("task-workspaces", "bot", "thread");
const names = (files: number) => Array.from({ length: files }, (_, at) => `file-${at}.txt`);

async function staged(files: number) {
  const source = directory(), target = directory();
  mkdirSync(join(source, FOLDER), { recursive: true });
  for (const name of names(files)) writeFileSync(join(source, FOLDER, name), `restored ${name}`);
  writeFileSync(join(source, "bots.json"), JSON.stringify([{ id: "restored" }]));
  writeFileSync(join(target, "bots.json"), JSON.stringify([{ id: "original" }]));
  const exported = await createWorkspaceBackup(source, { password: PASSWORD });
  const { id } = await stageWorkspaceBackup(target, exported.path, { password: PASSWORD });
  return { target, id, trial: join(target, ".backups", id, "apply", "data") };
}
const start = (target: string) => startPendingWorkspaceRestore(target, { log: () => {} });
const botOf = (target: string) => JSON.parse(readFileSync(join(target, "bots.json"), "utf8"))[0].id;
const filesOf = (target: string) => names(readdirSync(join(target, FOLDER)).length).map((name) => readFileSync(join(target, FOLDER, name), "utf8"));
const restoredFiles = (files: number) => names(files).map((name) => `restored ${name}`);

function killedWhileCopying(at: number, call: string) {
  const module = (path: string) => JSON.stringify(pathToFileURL(join(import.meta.dirname, path)).href);
  const code = `
    import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module"; import { sep } from "node:path";
    const open = fs.openSync;
    let copied = 0;
    fs.openSync = (path, ...rest) => {
      if (String(path).includes(sep + "apply" + sep) && /file-\\d+\\.txt$/.test(String(path)) && copied++ === ${at}) process.kill(process.pid, "SIGKILL");
      return open(path, ...rest);
    };
    syncBuiltinESMExports();
    const { commitPendingWorkspaceRestore } = await import(${module("workspace-backup.ts")});
    const { startPendingWorkspaceRestore } = await import(${module("workspace-restore-attempts.ts")});
    ${call}
    process.stdout.write("finished");`;
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--input-type=module", "-e", code],
    { encoding: "utf8" });
  expect(child.stderr).toBe("");
  expect(child.stdout).toBe("");
  expect(child.status).not.toBe(0);
}

it("making a backup forces no more to disk for many files than for few, and its whole archive is on disk when it is done", async () => {
  const make = async (files: number) => {
    const source = directory();
    mkdirSync(join(source, FOLDER), { recursive: true });
    for (const name of names(files)) writeFileSync(join(source, FOLDER, name), `restored ${name}`);
    writeFileSync(join(source, "bots.json"), JSON.stringify([{ id: "restored" }]));
    watchDisk();
    const { path } = await createWorkspaceBackupSnapshot(source, { password: PASSWORD });
    return { path, syncs: disk.syncs, archive: lstatSync(path, { bigint: true }), sizes: new Map(disk.sizes) };
  };
  const few = await make(3), many = await make(60);
  expect(many.syncs).toBe(few.syncs);
  expect(many.sizes.get(String(many.archive.ino))).toBe(Number(many.archive.size));

  const target = directory();
  const { id } = await stageWorkspaceBackup(target, many.path, { password: PASSWORD });
  commitPendingWorkspaceRestore(target, id);
  expect(start(target)).toMatchObject({ restored: true, id });
  expect(filesOf(target)).toEqual(restoredFiles(60));
});

it("confirming a restore forces no more to disk for many files than for few; the start still forces every file it installs, before its journal", async () => {
  const confirm = async (files: number) => {
    const place = await staged(files);
    watchDisk();
    commitPendingWorkspaceRestore(place.target, place.id);
    return { ...place, syncs: disk.syncs };
  };
  const few = await confirm(3), many = await confirm(60);
  expect(many.syncs).toBe(few.syncs);
  expect(filesOf(many.trial)).toEqual(restoredFiles(60));

  watchDisk();
  expect(start(many.target)).toMatchObject({ restored: true, id: many.id });
  const inode = (path: string) => String(lstatSync(join(many.target, path), { bigint: true }).ino);
  const installed = ["bots.json", ...names(60).map((name) => join(FOLDER, name))];
  expect(installed.filter((path) => !disk.beforeJournal?.has(inode(path)))).toEqual([]);
});

it("the start never installs the confirmed trial copy: one a power loss emptied, or left with other files, changes nothing", async () => {
  const { target, id, trial } = await staged(5);
  commitPendingWorkspaceRestore(target, id);
  for (const name of names(5)) writeFileSync(join(trial, FOLDER, name), "");
  writeFileSync(join(trial, "bots.json"), "");
  writeFileSync(join(trial, FOLDER, "file-99.txt"), "not in the backup");
  expect(start(target)).toMatchObject({ restored: true, id });
  expect(botOf(target)).toBe("restored");
  expect(readdirSync(join(target, FOLDER)).sort()).toEqual(names(5).sort());
  expect(filesOf(target)).toEqual(restoredFiles(5));
});

it("killed in the middle of the trial copy: nothing waits, the original workspace opens, and confirming again restores it whole", async () => {
  const { target, id, trial } = await staged(6);
  killedWhileCopying(3, `commitPendingWorkspaceRestore(${JSON.stringify(target)}, ${JSON.stringify(id)});`);
  expect(readdirSync(join(trial, FOLDER))).toHaveLength(3);
  expect(readPendingWorkspaceRestoreMetadata(target)).toBeNull();
  expect(start(target)).toEqual({ restored: false });
  expect(botOf(target)).toBe("original");
  expect(existsSync(join(target, FOLDER))).toBe(false);

  commitPendingWorkspaceRestore(target, id);
  expect(start(target)).toMatchObject({ restored: true, id });
  expect(botOf(target)).toBe("restored");
  expect(filesOf(target)).toEqual(restoredFiles(6));
});

it("killed in the middle of the install after a confirmed trial: the original workspace is untouched, and the next start installs it whole", async () => {
  const { target, id, trial } = await staged(6);
  commitPendingWorkspaceRestore(target, id);
  killedWhileCopying(3, `startPendingWorkspaceRestore(${JSON.stringify(target)}, { log: () => {} });`);
  expect(readdirSync(join(trial, FOLDER))).toHaveLength(3);
  expect(botOf(target)).toBe("original");
  expect(existsSync(join(target, FOLDER))).toBe(false);
  expect(existsSync(join(target, ".backups", "restore-journal.json"))).toBe(false);

  expect(start(target)).toMatchObject({ restored: true, id });
  expect(botOf(target)).toBe("restored");
  expect(filesOf(target)).toEqual(restoredFiles(6));
});
