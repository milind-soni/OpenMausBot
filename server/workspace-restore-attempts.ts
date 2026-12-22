// A restore waits in .backups/pending-restore.json and is installed at the server's next start, before it listens, in one
// pass. A start stopped part-way (a quit, a desktop that stopped waiting, a crash, a Cloud's own restart) leaves the
// workspace as it was, and the next start begins the pass again. So each start is counted beside the request, and after
// RESTORE_START_LIMIT starts that did not finish, or one that failed for a reason a second pass would meet again, the
// request is set aside (renamed, never deleted, its staged backup kept until removed; only the partial copy made from
// it, rebuilt by any start, is removed) and the workspace opens as it was.
//
// Only while nothing of the workspace was touched: once a restore's copy has begun (its journal or its safety copy exists)
// the recovery decides alone, as before. When that recovery cannot finish on its own, the note says it needs attention.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { applyPendingWorkspaceRestore, type WorkspaceRestoreResult } from "./workspace-backup.ts";
import { hashFile } from "./workspace-backup-common.ts";
import { SET_ASIDE_REQUEST_PREFIX } from "./workspace-backup-policy.ts";
import { diskErrorText } from "./workspace-backup-transfer.ts";

/** Starts a restore may take that do not finish before it is set aside. */
export const RESTORE_START_LIMIT = 2;
export const RESTORE_ATTEMPTS_FILE = "restore-attempts.json";
/** The receipt the desktop reads to tell the person, once, that a restore was not installed. */
export const RESTORE_SET_ASIDE_FILE = "restore-set-aside.json";
/** The words applyPendingWorkspaceRestore throws with once it rolled a restore back. */
export const RESTORE_ROLLED_BACK_TEXT = "The workspace restore failed and the previous workspace was recovered.";
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The receipt a restore that was not installed leaves (`.backups/restore-set-aside.json`). `unfinished`: its starts ran out;
 * `failed`: one failed for `error`; `attention`: its copy began and the recovery stops this start, as it will every start
 * until someone helps (`error` says why). `keptAs`: the request's new name in `.backups`, when it was set aside here. */
export interface RestoreSetAside { id: string | null; at: string; reason: "unfinished" | "failed" | "attention"; starts: number; error?: string; keptAs?: string }
/** `limit`: for the desktop, to say how many tries are left. `manifest`: the sha256 of the staged manifest.json that a start
 * checked every file against (`checked`); a later start skips that check only for the same manifest. */
type Attempts = { id: string | null; starts: number; limit: number; startedAt: string; checked?: true; manifest?: string };
type Apply = typeof applyPendingWorkspaceRestore;

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
function readJson(path: string): unknown {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; }
}
const write = (path: string, value: unknown) => writeFileAtomic(path, JSON.stringify(value), { mode: 0o600 });
const message = (error: unknown) => diskErrorText(error) ?? (error instanceof Error ? error.message : String(error));
const size = (bytes: unknown) => typeof bytes !== "number" || !Number.isFinite(bytes) ? "" : bytes >= 1024 ** 3 ? ` (${(bytes / 1024 ** 3).toFixed(1)} GB)` : ` (${Math.max(1, Math.round(bytes / 1024 ** 2))} MB)`;

/** The receipt of the last restore that was not installed here, or null. */
export function readRestoreSetAside(dataDir: string): RestoreSetAside | null {
  const value = readJson(join(dataDir, ".backups", RESTORE_SET_ASIDE_FILE));
  return record(value) && (value.reason === "unfinished" || value.reason === "failed" || value.reason === "attention") ? value as unknown as RestoreSetAside : null;
}

/** Call where applyPendingWorkspaceRestore was called: after the data-directory lease, before anything reads app state. */
export function startPendingWorkspaceRestore(dataDir: string, { limit = RESTORE_START_LIMIT, apply = applyPendingWorkspaceRestore, now = () => new Date(), log = (line: string) => console.warn(line) }:
  { limit?: number; apply?: Apply; now?: () => Date; log?: (line: string) => void } = {}): WorkspaceRestoreResult {
  const root = join(dataDir, ".backups");
  const pendingFile = join(root, "pending-restore.json"), journalFile = join(root, "restore-journal.json"), attemptsFile = join(root, RESTORE_ATTEMPTS_FILE);
  const notice = (receipt: Omit<RestoreSetAside, "at">) => {
    try { write(join(root, RESTORE_SET_ASIDE_FILE), { ...receipt, at: now().toISOString() }); }
    catch (error) { log(`workspace restore: could not save the note that restore ${receipt.id ?? "(unreadable)"} was not installed (${message(error)})`); }
  };
  const forget = () => { try { rmSync(attemptsFile, { force: true }); } catch {} };
  const rolledBack = (result: WorkspaceRestoreResult, starts: number) => {
    if (result.rolledBack) notice({ id: result.id ?? null, reason: "failed", starts, error: RESTORE_ROLLED_BACK_TEXT });
    return result;
  };
  const requested = readJson(pendingFile);
  const id = record(requested) && typeof requested.id === "string" ? requested.id : null;
  const copyBegan = () => {
    const journal = readJson(journalFile);
    // An unreadable journal is the recovery's to report.
    if (existsSync(journalFile) && (!record(journal) || journal.phase === "applying" || (id !== null && journal.id === id))) return true;
    return id !== null && ID.test(id) && existsSync(join(root, `safety-${id}`));
  };
  const job = id !== null && ID.test(id) ? join(root, id) : null;
  /** After a throw once the copy began: a state the recovery meets again at every start (an unreadable journal, a rollback
   * that found conflicting files, a safety copy holding originals with no journal for it, a commit it cannot finish). */
  const stuck = () => {
    if (existsSync(journalFile)) {
      const journal = readJson(journalFile);
      if (!record(journal) || !["applying", "committed", "rolled-back"].includes(String(journal.phase)) || journal.phase === "applying") return true;
      if (journal.phase === "committed" && journal.id === id && existsSync(pendingFile)) return true;
    }
    try { return existsSync(pendingFile) && job !== null && readdirSync(join(root, `safety-${id}`, "data")).length > 0; } catch { return false; }
  };
  /** The recovery threw once the copy began: the start fails as before, and the note says why. */
  const threwAfterCopy = (error: unknown, starts: number): never => {
    if (stuck()) {
      notice({ id, reason: "attention", starts, error: message(error) });
      log(`workspace restore: restore ${id ?? "(unreadable)"} needs attention: its copy began and its recovery stops every start (${message(error)}). The original files are kept in .backups; nothing was deleted`);
    } else if (!existsSync(pendingFile)) notice({ id, reason: "failed", starts, error: RESTORE_ROLLED_BACK_TEXT });
    throw error;
  };
  if (!existsSync(pendingFile) || copyBegan()) {
    forget();
    try { return rolledBack(apply(dataDir), 0); } catch (error) { return threwAfterCopy(error, 0); }
  }

  const saved = readJson(attemptsFile);
  const before = record(saved) && saved.id === id && Number.isSafeInteger(saved.starts) ? saved as unknown as Attempts : null;
  const starts = (before?.starts ?? 0) + 1;
  const setAside = (reason: RestoreSetAside["reason"], error?: string): WorkspaceRestoreResult => {
    const keptAs = `${SET_ASIDE_REQUEST_PREFIX}${id !== null && ID.test(id) ? id : "unreadable"}-${now().getTime()}.json`;
    try { renameSync(pendingFile, join(root, keptAs)); } catch (cause) {
      log(`workspace restore: restore ${id ?? "(unreadable)"} could not be set aside (${message(cause)}); the workspace opens as it was and the next start tries again`);
      return { restored: false };
    }
    forget();
    try { if (job !== null && lstatSync(job).isDirectory()) rmSync(join(job, "apply"), { recursive: true, force: true }); } catch {}
    notice({ id, reason, starts: reason === "unfinished" ? starts - 1 : starts, ...(error ? { error } : {}), keptAs });
    const ready = job !== null ? readJson(join(job, "ready.json")) : undefined;
    const bytes = record(ready) && record(ready.summary) ? ready.summary.bytes : undefined;
    log(`workspace restore: restore ${id ?? "(unreadable)"} was set aside and not installed (${reason === "unfinished" ? `${starts - 1} starts did not finish it` : error}); the workspace opened as it was. Its request is kept as .backups/${keptAs}${job !== null ? ` and its staged backup${size(bytes)} in .backups/${id}, until it is removed` : ""}`);
    return { restored: false };
  };
  if (before && before.starts >= limit) return setAside("unfinished");
  const manifestHash = () => {
    try {
      if (job === null) return null;
      const hash = createHash("sha256").update(readFileSync(join(job, "staged", "manifest.json")));
      const entries = join(job, "staged", "entries.ndjson");
      if (existsSync(entries)) hash.update(hashFile(entries));
      return hash.digest("hex");
    } catch { return null; }
  };
  const hash = before?.checked ? manifestHash() : null;
  const checked = before?.checked === true && hash !== null && before.manifest === hash;
  const attempt: Attempts = { id, starts, limit, startedAt: now().toISOString(), ...(checked ? { checked: true, manifest: hash } : {}) };
  try { write(attemptsFile, attempt); } catch (error) { return setAside("failed", message(error)); }
  log(`workspace restore: installing restore ${id ?? "(unreadable)"}, start ${starts} of at most ${limit}${checked ? " (its files were checked by an earlier start)" : ""}`);
  let result: WorkspaceRestoreResult;
  try {
    result = apply(dataDir, { checked, onChecked: () => { const manifest = manifestHash(); if (manifest) { try { write(attemptsFile, { ...attempt, checked: true, manifest }); } catch {} } } });
  } catch (error) {
    if (!copyBegan()) return setAside("failed", message(error));
    forget();
    return threwAfterCopy(error, starts);
  }
  forget();
  return rolledBack(result, starts);
}
