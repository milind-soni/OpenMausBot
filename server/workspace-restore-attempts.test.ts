import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hostTimeout } from "./testing/host-timeout.ts";
import { applyPendingWorkspaceRestore, commitPendingWorkspaceRestore, createWorkspaceBackup, removeWorkspaceBackupJob, stageWorkspaceBackup } from "./workspace-backup.ts";
import { NO_ROOM_TEXT } from "./workspace-backup-transfer.ts";
import { RESTORE_ATTEMPTS_FILE, RESTORE_ROLLED_BACK_TEXT, RESTORE_SET_ASIDE_FILE, RESTORE_START_LIMIT, readRestoreSetAside, startPendingWorkspaceRestore } from "./workspace-restore-attempts.ts";

vi.mock("node:crypto", async (original) => (await import("./testing/memo-scrypt.ts")).memoScrypt(await original()));

const PASSWORD = "correct horse battery staple";
const NOW = new Date("2026-12-15T10:00:00.000Z");
const scratch: string[] = [];
const directory = () => { const path = mkdtempSync(join(tmpdir(), "omb-restore-attempts-")); scratch.push(path); return path; };
afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }); });
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const json = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));

/** A workspace with a restore waiting for its next start, as Settings leaves it. */
async function waiting() {
  const source = directory();
  writeFileSync(join(source, "note.txt"), "restored workspace");
  const exported = await createWorkspaceBackup(source, { password: PASSWORD });
  const target = directory();
  writeFileSync(join(target, "note.txt"), "original workspace");
  const staged = await stageWorkspaceBackup(target, exported.path, { password: PASSWORD });
  commitPendingWorkspaceRestore(target, staged.id);
  const root = join(target, ".backups");
  return { target, root, id: staged.id, stagedNote: join(root, staged.id, "staged", "data", "note.txt") };
}
const manifestHash = (root: string, id: string) => createHash("sha256").update(readFileSync(join(root, id, "staged", "manifest.json"))).digest("hex");
/** What a start stopped part-way leaves: the record it wrote before the restore began, marked once every file was checked
 * against the staged manifest as it is now (or as `manifest` says). */
const stopped = (root: string, id: string, starts: number, manifest = manifestHash(root, id)) =>
  json(join(root, RESTORE_ATTEMPTS_FILE), { id, starts, limit: RESTORE_START_LIMIT, startedAt: NOW.toISOString(), checked: true, manifest });
/** A staged manifest that still names every file by its hash but miscounts the bots: only the full check finds it. */
function miscountBots(root: string, id: string) {
  const file = join(root, id, "staged", "manifest.json");
  const manifest = readJson(file);
  manifest.summary.bots += 1;
  writeFileSync(file, JSON.stringify(manifest));
}
const setAsideFiles = (root: string) => readdirSync(root).filter((name) => name.startsWith("pending-restore.set-aside-"));
const start = (target: string, apply: typeof applyPendingWorkspaceRestore = applyPendingWorkspaceRestore, log: string[] = []) =>
  startPendingWorkspaceRestore(target, { apply, now: () => NOW, log: (line) => log.push(line) });

describe("a restore installed at start", () => {
  it("never started: counts the start before the restore begins, marks it once its files are checked, and installs it", async () => {
    const { target, root, id } = await waiting();
    const seen: unknown[] = [];
    const result = start(target, (dataDir, check) => {
      seen.push(readJson(join(root, RESTORE_ATTEMPTS_FILE)), check?.checked);
      return applyPendingWorkspaceRestore(dataDir, { ...check, onChecked: () => { check?.onChecked?.(); seen.push(readJson(join(root, RESTORE_ATTEMPTS_FILE))); } });
    });
    expect(seen).toEqual([{ id, starts: 1, limit: RESTORE_START_LIMIT, startedAt: NOW.toISOString() }, false,
      { id, starts: 1, limit: RESTORE_START_LIMIT, startedAt: NOW.toISOString(), checked: true, manifest: manifestHash(root, id) }]);
    expect(result).toMatchObject({ restored: true, id });
    expect(readFileSync(join(target, "note.txt"), "utf8")).toBe("restored workspace");
    expect(existsSync(join(root, RESTORE_ATTEMPTS_FILE))).toBe(false);
    expect(existsSync(join(root, RESTORE_SET_ASIDE_FILE))).toBe(false);
  }, hostTimeout(60_000));

  it("with nothing waiting does what a start always did, and writes nothing", () => {
    const target = directory();
    mkdirSync(join(target, ".backups"));
    expect(start(target)).toEqual({ restored: false });
    expect(readdirSync(join(target, ".backups"))).toEqual([]);
  });

  it("start 1 runs the full check: a summary that miscounts, with every file's hash right, is set aside at once", async () => {
    const { target, root, id } = await waiting();
    miscountBots(root, id);
    const checks: unknown[] = [];
    expect(start(target, (dataDir, check) => { checks.push(check?.checked); return applyPendingWorkspaceRestore(dataDir, check); })).toEqual({ restored: false });
    expect(checks).toEqual([false]);
    expect(readRestoreSetAside(target)).toMatchObject({ id, reason: "failed", starts: 1, error: "The backup roster does not match its summary." });
    expect(readFileSync(join(target, "note.txt"), "utf8")).toBe("original workspace");
  });

  it("a later start skips the check only for the very manifest an earlier start checked", async () => {
    const { target, root, id } = await waiting();
    stopped(root, id, 1);
    miscountBots(root, id);
    const checks: unknown[] = [];
    expect(start(target, (dataDir, check) => { checks.push(check?.checked); return applyPendingWorkspaceRestore(dataDir, check); })).toEqual({ restored: false });
    expect(checks, "the manifest changed after the check: the full check runs again").toEqual([false]);
    expect(readRestoreSetAside(target)).toMatchObject({ id, reason: "failed", error: "The backup roster does not match its summary." });
    // The same miscount, checked against this very manifest by an earlier start, is trusted: the skip is real.
    const again = await waiting();
    miscountBots(again.root, again.id);
    stopped(again.root, again.id, 1);
    expect(start(again.target)).toMatchObject({ restored: true, id: again.id });
  });

  it("validated, then stopped: the next start skips the check, and the copy still checks every file", async () => {
    const { target, root, id } = await waiting();
    stopped(root, id, 1);
    const checks: unknown[] = [];
    const result = start(target, (dataDir, check) => { checks.push(check?.checked); return applyPendingWorkspaceRestore(dataDir, check); });
    expect(checks).toEqual([true]);
    expect(result).toMatchObject({ restored: true, id });
    expect(readFileSync(join(target, "note.txt"), "utf8")).toBe("restored workspace");
  });

  it(`validated, then stopped ${RESTORE_START_LIMIT} times: the request is set aside, its backup kept, and the workspace opens as it was`, async () => {
    const { target, root, id, stagedNote } = await waiting();
    stopped(root, id, RESTORE_START_LIMIT);
    const apply = vi.fn(applyPendingWorkspaceRestore), log: string[] = [];
    expect(start(target, apply, log)).toEqual({ restored: false });
    expect(apply).not.toHaveBeenCalled();
    expect(readFileSync(join(target, "note.txt"), "utf8")).toBe("original workspace");
    expect(existsSync(join(root, "pending-restore.json"))).toBe(false);
    const [kept] = setAsideFiles(root);
    expect(kept).toBe(`pending-restore.set-aside-${id}-${NOW.getTime()}.json`);
    expect(readJson(join(root, kept!))).toEqual({ id });
    expect(readFileSync(stagedNote, "utf8")).toBe("restored workspace");
    expect(existsSync(join(root, id, "apply")), "the partial copy made from the staged backup is removed: any start makes it again").toBe(false);
    expect(readRestoreSetAside(target)).toEqual({ id, at: NOW.toISOString(), reason: "unfinished", starts: RESTORE_START_LIMIT, keptAs: kept });
    expect(existsSync(join(root, RESTORE_ATTEMPTS_FILE))).toBe(false);
    expect(log.join("\n")).toMatch(new RegExp(`restore ${id} was set aside and not installed \\(2 starts did not finish it\\); the workspace opened as it was\\. Its request is kept as \\.backups/${kept!.replaceAll(".", "\\.")} and its staged backup \\([0-9]+ MB\\) in \\.backups/${id}, until it is removed`));
    // Nothing that cleans up backups may take the staged copy of a restore set aside.
    expect(() => removeWorkspaceBackupJob(target, id)).toThrow(/restore was set aside; it is kept/);
    // A later start has nothing to do; the same backup can be chosen again.
    expect(start(target)).toEqual({ restored: false });
    commitPendingWorkspaceRestore(target, id);
    expect(start(target)).toMatchObject({ restored: true, id });
  });

  it("copy began, then stopped: the recovery runs as before, however many starts there were, and nothing is set aside", async () => {
    const { target, root, id } = await waiting();
    stopped(root, id, RESTORE_START_LIMIT + 3);
    const safety = join(root, `safety-${id}`);
    mkdirSync(join(safety, "data"), { recursive: true });
    json(join(safety, "manifest.json"), { id, originalEntries: ["note.txt"] });
    renameSync(join(target, "note.txt"), join(safety, "data", "note.txt"));
    json(join(root, "restore-journal.json"), { id, phase: "applying", existing: ["note.txt"], incoming: ["note.txt"] });
    expect(start(target)).toMatchObject({ restored: false, rolledBack: true, id });
    expect(readFileSync(join(target, "note.txt"), "utf8")).toBe("original workspace");
    expect(setAsideFiles(root)).toEqual([]);
    expect(readRestoreSetAside(target)).toMatchObject({ id, reason: "failed", error: RESTORE_ROLLED_BACK_TEXT });
  });

  it("a safety copy with originals in it but no journal: the recovery's own refusal stands, start after start, and the note says it needs attention", async () => {
    const { target, root, id } = await waiting();
    stopped(root, id, RESTORE_START_LIMIT);
    const saved = join(root, `safety-${id}`, "data");
    mkdirSync(saved, { recursive: true });
    renameSync(join(target, "note.txt"), join(saved, "note.txt"));
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(() => start(target)).toThrow(/safety copy already exists/i);
      expect(existsSync(join(root, "pending-restore.json"))).toBe(true);
      expect(readFileSync(join(saved, "note.txt"), "utf8")).toBe("original workspace");
      expect(readRestoreSetAside(target)).toMatchObject({ id, reason: "attention", error: expect.stringMatching(/safety copy already exists/i) });
      expect(existsSync(join(root, RESTORE_ATTEMPTS_FILE)), "no try is counted, and none is said to be left").toBe(false);
    }
    expect(setAsideFiles(root)).toEqual([]);
  });

  it("an unreadable journal needs attention at every start, and nothing is set aside or counted", async () => {
    const { target, root, id } = await waiting();
    stopped(root, id, 1);
    writeFileSync(join(root, "restore-journal.json"), "{\"id\":");
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(() => start(target)).toThrow();
      expect(readRestoreSetAside(target)).toMatchObject({ reason: "attention" });
      expect(existsSync(join(root, "pending-restore.json"))).toBe(true);
      expect(existsSync(join(root, RESTORE_ATTEMPTS_FILE))).toBe(false);
    }
    expect(readFileSync(join(target, "note.txt"), "utf8")).toBe("original workspace");
  });

  it("a rollback that finds conflicting files needs attention, and keeps both copies", async () => {
    const { target, root, id } = await waiting();
    const safety = join(root, `safety-${id}`);
    mkdirSync(join(safety, "data"), { recursive: true });
    json(join(safety, "manifest.json"), { id, originalEntries: ["note.txt"] });
    writeFileSync(join(safety, "data", "note.txt"), "original workspace");
    // The original moved aside, and something else wrote a file of the same name since: the rollback can't put it back.
    writeFileSync(join(target, "note.txt"), "a file written since");
    json(join(root, "restore-journal.json"), { id, phase: "applying", existing: ["note.txt"], incoming: [] });
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(() => start(target)).toThrow(/conflicting files/);
      expect(readRestoreSetAside(target)).toMatchObject({ id, reason: "attention", error: expect.stringMatching(/conflicting files/) });
    }
    expect(readFileSync(join(safety, "data", "note.txt"), "utf8")).toBe("original workspace");
    expect(readFileSync(join(target, "note.txt"), "utf8")).toBe("a file written since");
  });

  it("an earlier restore's committed journal never makes a new restore that stopped before its own journal need attention", async () => {
    const { target, root, id } = await waiting();
    const earlier = "33333333-3333-4333-8333-333333333333";
    json(join(root, "restore-journal.json"), { id: earlier, phase: "committed", existing: [], incoming: [] });
    const failed = new Error("stopped after its safety folder, before its journal");
    expect(() => start(target, () => { mkdirSync(join(root, `safety-${id}`, "data"), { recursive: true }); throw failed; })).toThrow(failed);
    expect(readRestoreSetAside(target)?.reason).not.toBe("attention");
    expect(existsSync(join(root, "pending-restore.json"))).toBe(true);
    // The next start takes the path it would have without that journal: an empty safety copy is a preparation that never
    // moved anything, so the request is dropped and the workspace opens as it was.
    expect(start(target)).toMatchObject({ restored: false, rolledBack: true, id });
    expect(readRestoreSetAside(target)).toMatchObject({ id, reason: "failed", error: RESTORE_ROLLED_BACK_TEXT });
    expect(existsSync(join(root, "pending-restore.json"))).toBe(false);
    expect(readFileSync(join(target, "note.txt"), "utf8")).toBe("original workspace");
    expect(readdirSync(join(root, `safety-${id}`, "data"))).toEqual([]);
    expect(readJson(join(root, "restore-journal.json"))).toEqual({ id: earlier, phase: "committed", existing: [], incoming: [] });
    expect(readFileSync(join(root, id, "staged", "data", "note.txt"), "utf8")).toBe("restored workspace");
  });

  it("an attempts record left over once the copy began, or with nothing waiting, is cleared", async () => {
    const { target, root, id } = await waiting();
    stopped(root, id, 1);
    rmSync(join(root, "pending-restore.json"));
    expect(start(target)).toEqual({ restored: false });
    expect(existsSync(join(root, RESTORE_ATTEMPTS_FILE))).toBe(false);
  });

  it("a copy that fails once it began: the error stands, as the recovery left it, and the person is told", async () => {
    const { target, root, id } = await waiting();
    const failed = new Error(RESTORE_ROLLED_BACK_TEXT);
    expect(() => start(target, () => {
      json(join(root, "restore-journal.json"), { id, phase: "rolled-back", existing: [], incoming: [] });
      rmSync(join(root, "pending-restore.json"));
      throw failed;
    })).toThrow(failed);
    expect(setAsideFiles(root)).toEqual([]);
    expect(readRestoreSetAside(target)).toMatchObject({ id, reason: "failed", starts: 1, error: RESTORE_ROLLED_BACK_TEXT });
  });

  it("definite failure: a staged file that fails its checksum is set aside on the first start", async () => {
    const { target, root, id, stagedNote } = await waiting();
    writeFileSync(stagedNote, "RESTORED WORKSPACE");
    expect(start(target)).toEqual({ restored: false });
    expect(readFileSync(join(target, "note.txt"), "utf8")).toBe("original workspace");
    expect(readRestoreSetAside(target)).toMatchObject({ id, reason: "failed", starts: 1, error: "A workspace backup file failed its checksum." });
    expect(setAsideFiles(root)).toHaveLength(1);
    expect(existsSync(join(root, `safety-${id}`))).toBe(false);
  });

  it("definite failure: a file changed after an earlier start checked it fails in the copy, before the workspace is touched", async () => {
    const { target, id, stagedNote } = await waiting();
    stopped(join(target, ".backups"), id, 1);
    writeFileSync(stagedNote, "RESTORED WORKSPACE");
    expect(start(target)).toEqual({ restored: false });
    expect(readFileSync(join(target, "note.txt"), "utf8")).toBe("original workspace");
    expect(readRestoreSetAside(target)).toMatchObject({ id, reason: "failed", error: "A workspace backup file failed its checksum." });
  });

  it("definite failure: no room on the disk says so in words a person can act on", async () => {
    const { target, id } = await waiting();
    const full = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC", syscall: "write" });
    expect(start(target, () => { throw full; })).toEqual({ restored: false });
    expect(readRestoreSetAside(target)).toMatchObject({ id, reason: "failed", error: NO_ROOM_TEXT });
  });

  it("definite failure: a request that can't be read is set aside, not read again at every start", async () => {
    const target = directory();
    const root = join(target, ".backups");
    mkdirSync(root);
    writeFileSync(join(root, "pending-restore.json"), "{\"id\":");
    expect(start(target)).toEqual({ restored: false });
    expect(setAsideFiles(root)).toEqual([`pending-restore.set-aside-unreadable-${NOW.getTime()}.json`]);
    expect(readRestoreSetAside(target)).toMatchObject({ id: null, reason: "failed" });
    expect(start(target)).toEqual({ restored: false });
  });

  it("a staged backup removed meanwhile is set aside on the first start", async () => {
    const { target, root, id } = await waiting();
    rmSync(join(root, id), { recursive: true });
    expect(start(target)).toEqual({ restored: false });
    expect(readRestoreSetAside(target)).toMatchObject({ id, reason: "failed" });
    expect(readFileSync(join(target, "note.txt"), "utf8")).toBe("original workspace");
  });
});
