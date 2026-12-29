import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, verificationServerArgs, verificationServerEnvironment } from "../scripts/control-omb.ts";
import { verifyWorkspaceBackup } from "../scripts/verify-workspace-backup.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { commitPendingWorkspaceRestore, createWorkspaceBackup, stageWorkspaceBackup } from "./workspace-backup.ts";
import { readRestoreSetAside, RESTORE_ATTEMPTS_FILE, RESTORE_START_LIMIT } from "./workspace-restore-attempts.ts";

it("starts the server with the original workspace after an interrupted restore preparation", async () => {
  const fixture = await launchVerificationServer({});
  const source = mkdtempSync(join(tmpdir(), "omb-restore-prepare-"));
  let restarted: ChildProcess | undefined;
  try {
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    writeFileSync(join(source, "note.txt"), "new workspace");
    const target = fixture.info.dataDir;
    writeFileSync(join(target, "note.txt"), "original workspace");
    const password = "fixture-backup-password-only";
    const exported = await createWorkspaceBackup(source, { password });
    const staged = await stageWorkspaceBackup(target, exported.path, { password });
    commitPendingWorkspaceRestore(target, staged.id);
    mkdirSync(join(target, ".backups", `safety-${staged.id}`, "data"), { recursive: true });
    const env = verificationServerEnvironment({}, join(source, "home"), Number(new URL(fixture.info.url).port));
    env.OMB_DATA_DIR = target;
    mkdirSync(env.TMPDIR!, { recursive: true });
    const log = openSync(fixture.info.logPath, "a", 0o600);
    try {
      restarted = spawn(process.execPath, verificationServerArgs(env), { env, stdio: ["ignore", log, log] });
    } finally { closeSync(log); }
    await expect.poll(async () => {
      try {
        const response = await fetch(`${fixture.info.url}/api/health`, { signal: AbortSignal.timeout(1_000) });
        const health = await response.json() as { pid?: number };
        return response.ok && health.pid === restarted!.pid;
      } catch { return false; }
    }, { timeout: 20_000 }).toBe(true);
    const response = await fetch(`${fixture.info.url}/api/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ app: "openmausbot", pid: restarted.pid });
    expect(readFileSync(join(target, "note.txt"), "utf8")).toBe("original workspace");
    expect(existsSync(join(target, ".backups", "pending-restore.json"))).toBe(false);
  } finally {
    if (restarted) await waitForExit(restarted, { signal: "SIGTERM" });
    await fixture.close();
    rmSync(source, { recursive: true, force: true });
  }
}, 60_000);

it("starts the server with the original workspace once a restore's starts ran out, and sets the restore aside", async () => {
  const fixture = await launchVerificationServer({});
  const source = mkdtempSync(join(tmpdir(), "omb-restore-starts-"));
  let restarted: ChildProcess | undefined;
  try {
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    writeFileSync(join(source, "note.txt"), "new workspace");
    const target = fixture.info.dataDir;
    writeFileSync(join(target, "note.txt"), "original workspace");
    const password = "fixture-backup-password-only";
    const exported = await createWorkspaceBackup(source, { password });
    const staged = await stageWorkspaceBackup(target, exported.path, { password });
    commitPendingWorkspaceRestore(target, staged.id);
    writeFileSync(join(target, ".backups", RESTORE_ATTEMPTS_FILE), JSON.stringify({ id: staged.id, starts: RESTORE_START_LIMIT, startedAt: new Date().toISOString(), checked: true }));
    const env = verificationServerEnvironment({}, join(source, "home"), Number(new URL(fixture.info.url).port));
    env.OMB_DATA_DIR = target;
    mkdirSync(env.TMPDIR!, { recursive: true });
    const log = openSync(fixture.info.logPath, "a", 0o600);
    try {
      restarted = spawn(process.execPath, verificationServerArgs(env), { env, stdio: ["ignore", log, log] });
    } finally { closeSync(log); }
    await expect.poll(async () => {
      try {
        const response = await fetch(`${fixture.info.url}/api/health`, { signal: AbortSignal.timeout(1_000) });
        const health = await response.json() as { pid?: number };
        return response.ok && health.pid === restarted!.pid;
      } catch { return false; }
    }, { timeout: 20_000 }).toBe(true);
    expect(readFileSync(join(target, "note.txt"), "utf8")).toBe("original workspace");
    expect(existsSync(join(target, ".backups", "pending-restore.json"))).toBe(false);
    expect(readdirSync(join(target, ".backups")).filter((name) => name.startsWith(`pending-restore.set-aside-${staged.id}-`))).toHaveLength(1);
    expect(existsSync(join(target, ".backups", staged.id, "staged", "data", "note.txt"))).toBe(true);
    expect(readRestoreSetAside(target)).toMatchObject({ id: staged.id, reason: "unfinished", starts: RESTORE_START_LIMIT });
    expect(readFileSync(fixture.info.logPath, "utf8")).toContain(`restore ${staged.id} was set aside and not installed`);
  } finally {
    if (restarted) await waitForExit(restarted, { signal: "SIGTERM" });
    await fixture.close();
    rmSync(source, { recursive: true, force: true });
  }
}, 60_000);

it("restores an encrypted workspace through the real server and continues its original chat", async () => {
  const result = await verifyWorkspaceBackup();
  console.info(JSON.stringify(result));
  expect(result).toMatchObject({
    ok: true, identicalIds: true, transcriptPreserved: true, conversationContinued: true,
    attachmentBytesPreserved: true, skillAndProfilePreserved: true, sourceCredentialsExcluded: true, destinationCredentialsUnchanged: true,
    clientStateAllowlisted: true, oldDataSafetyCopy: true,
  });
}, 150_000);
