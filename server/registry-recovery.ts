// The recovery choices of a flipped folder that stopped (docs/design/threads-in-sqlite.md, section 4 (c2)). A choice
// is offered only when it can work on this folder now, and it is applied only against a recorded stop that offers it,
// while nothing has registry.db open (the doctor under the folder's lease, or the server before it opens the store).
// Nothing here removes a file: what a choice replaces is renamed aside in the data folder (registry-aside.ts), and
// each choice can be run again from any point it was interrupted at.
import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { renameWithRetry, writeFileAtomic } from "./atomic.ts";
import { asidePath, databaseSidecars, moveDatabaseAside, moveFileAside } from "./registry-aside.ts";
import { quickCheck, REGISTRY_DB, registryDbPath } from "./registry-db.ts";
import { FLIPPED_VERSION, hashFileText } from "./registry-flipped-io.ts";
import { readGenerationFile, REGISTRY_GENERATION_FILE, writeGenerationFile } from "./registry-generation.ts";
import { folderState } from "./registry-state.ts";
import { clearRegistryStop, readRegistryStop, writeRegistryStop, type RegistryRecoveryChoiceId, type RegistryStop, type RegistryStopReason } from "./registry-stop.ts";

export const REGISTRY_BACKUPS_DIR = "registry-backups";
const FILES = ["bots", "groups"] as const;
const DATABASE_REASONS: readonly RegistryStopReason[] = ["db_missing", "db_damaged", "db_not_flipped"];
const OLDER_ROWS_REASONS: readonly RegistryStopReason[] = ["missing_active_thread", "newer_record", "newer_generation"];

type DbIdentity = { database: string; generation: number; history: string[] };

/** What a saved or live database says of itself, read without changing it; null unless it is a sound flipped database. */
function flippedIdentity(dbPath: string): DbIdentity | null {
  let db: DatabaseSync | null = null;
  try {
    if (!statSync(dbPath).isFile()) return null;
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    if (quickCheck(db) !== "ok") return null;
    if (Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version) !== FLIPPED_VERSION) return null;
    const word = (key: string): string => {
      const raw = (db!.prepare("SELECT value FROM registry_meta WHERE key = ?").get(key) as { value?: unknown } | undefined)?.value;
      if (typeof raw !== "string") return "";
      try { const decoded: unknown = JSON.parse(raw); return typeof decoded === "string" || typeof decoded === "number" ? String(decoded) : raw; } catch { return raw; }
    };
    const layout = word("layout"), database = word("database_id"), generation = Number(word("generation") || "0");
    if ((layout !== "rows" && layout !== "flipping") || !database || !Number.isSafeInteger(generation)) return null;
    db.prepare("SELECT COUNT(*) FROM threads").get();
    let history: string[] = [];
    try { history = (JSON.parse(word("history.bots") || "[]") as { hash?: unknown }[]).map((entry) => String(entry?.hash ?? "")); } catch {}
    return { database, generation, history };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

/** The saved copy "restore the newest saved copy" would use: the newest sound one in registry-backups/, preferring one
 * whose history holds the current bots.json. Null when there is none (nothing makes these copies before the flip
 * release, so the choice is not offered until one exists). */
export function restorableCopy(dataDir: string): string | null {
  const dir = join(dataDir, REGISTRY_BACKUPS_DIR);
  let names: string[];
  try { names = readdirSync(dir); } catch { return null; }
  const sound = names
    .filter((name) => /^registry-[\w.-]+\.db$/.test(name))
    .map((name) => {
      const path = join(dir, name);
      try { return { path, mtimeMs: statSync(path).mtimeMs, identity: flippedIdentity(path) }; } catch { return null; }
    })
    .filter((copy): copy is { path: string; mtimeMs: number; identity: DbIdentity } => Boolean(copy?.identity))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (!sound.length) return null;
  let current: string | null = null;
  try { current = hashFileText(readFileSync(join(dataDir, "bots.json"), "utf8")); } catch {}
  return (sound.find((copy) => current !== null && copy.identity.history.includes(current)) ?? sound[0]!).path;
}

type Records = { text: string; list: Record<string, unknown>[] };

function readList(path: string): Records | null | "unreadable" {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "unreadable"; }
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? { text, list: parsed.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object") } : "unreadable";
  } catch {
    return "unreadable";
  }
}

const marked = (record: Record<string, unknown>): boolean => record.threadsIn !== undefined;
/** Every bot and every room that has threads carries them inside the file. */
const allInline = (file: (typeof FILES)[number], records: Records): boolean =>
  records.list.every((record) => (file === "groups" && record.dm === true) || Array.isArray(record.tasks));

/** "Start from the last full copy": each registry file that is flipped has a whole copy from before the flip. */
function beforeRowsPossible(dataDir: string): boolean {
  let any = false;
  for (const file of FILES) {
    const before = readList(join(dataDir, `${file}.before-rows.json`));
    const now = readList(join(dataDir, `${file}.json`));
    if (before === "unreadable") return false;
    if (before === null) {
      // Without a copy, this file must already be whole on its own (or not be there at all).
      if (file === "bots" || now === "unreadable" || (now !== null && (now.list.some(marked) || !allInline(file, now)))) return false;
      continue;
    }
    if (before.list.some(marked) || !allInline(file, before)) return false;
    any = true;
  }
  return any;
}

/** "Start from the threads in bots.json": every record still carries its threads inside the files (an older version
 * wrote them), so the files alone are a whole registry once their flipped marks are taken off. */
function takeInlinePossible(dataDir: string): boolean {
  let any = false;
  for (const file of FILES) {
    const now = readList(join(dataDir, `${file}.json`));
    if (now === "unreadable") return false;
    if (now === null) continue;
    if (!allInline(file, now)) return false;
    any = true;
  }
  return any;
}

/** The moment of the last choice that moved a database aside in this folder (`registry.db.aside-<time>`), or null. */
export function lastAsideStamp(dataDir: string): number | null {
  let newest: number | null = null;
  try {
    for (const name of readdirSync(dataDir)) {
      const stamp = /^registry\.db\.aside-(\d+)$/.exec(name)?.[1];
      if (stamp !== undefined && (newest === null || Number(stamp) > newest)) newest = Number(stamp);
    }
  } catch {}
  return newest;
}

/** For a stop on a missing database: the moment of the newest set an earlier choice moved aside, or undefined. It may
 * be weeks old, so it is not a choice the stop offers; the stop line gives its date and the doctor can put it back. */
export const olderAsideSet = (dataDir: string, reason: RegistryStopReason): number | undefined =>
  (reason === "db_missing" ? lastAsideStamp(dataDir) ?? undefined : undefined);

/** The choices that can work on this folder now, for a stop with this reason. Never one that cannot. */
export function offeredChoices(dataDir: string, reason: RegistryStopReason): RegistryRecoveryChoiceId[] {
  const copy = restorableCopy(dataDir) !== null;
  if (OLDER_ROWS_REASONS.includes(reason)) {
    return [...(flippedIdentity(registryDbPath(dataDir)) ? ["keep-rows" as const] : []), ...(copy ? ["restore-copy" as const] : [])];
  }
  if (!DATABASE_REASONS.includes(reason)) return [];
  // (Putting back what an earlier choice moved aside is never offered here: only a stop that carries a started choice
  // offers its undo, noteUnfinishedChoice. An older set is named, dated, for the doctor: olderAsideSet.)
  return [...(copy ? ["restore-copy" as const] : []), ...(beforeRowsPossible(dataDir) ? ["before-rows" as const] : []), ...(takeInlinePossible(dataDir) ? ["take-inline" as const] : [])];
}

/** Puts `source` at `dest` whole: copied beside it, synced, then renamed. */
function placeCopy(source: string, dest: string, stamp: number): void {
  const partial = `${dest}.placing-${stamp}`;
  copyFileSync(source, partial);
  try { chmodSync(partial, 0o600); } catch {}
  const fd = openSync(partial, "r+");
  try { fsyncSync(fd); } finally { closeSync(fd); }
  renameWithRetry(partial, dest);
}

function setDatabaseAside(dataDir: string, stamp: number): void {
  moveDatabaseAside(dataDir, stamp);
  moveFileAside(join(dataDir, REGISTRY_GENERATION_FILE), stamp);
}

/** The generation file for the database a choice leaves in place, saying a person accepted it as it is: the start that
 * follows does not stop on files that are newer than it. */
function acceptDatabase(dataDir: string, stamp: number, answers: string): void {
  const identity = flippedIdentity(registryDbPath(dataDir));
  if (!identity) throw new Error(`${REGISTRY_DB} cannot be read, so it cannot be kept as it is`);
  // What a person already accepted of this same database stays accepted: two stops answered one after the other
  // (the files are newer; an open conversation is missing) must not undo each other.
  const was = readGenerationFile(dataDir);
  const earlier = was && was.database === identity.database && was.accepted === identity.generation && was.for ? was.for.split("+") : [];
  moveFileAside(join(dataDir, REGISTRY_GENERATION_FILE), stamp);
  writeGenerationFile(dataDir, { database: identity.database, generation: identity.generation, accepted: identity.generation, for: [...new Set([...earlier, answers])].join("+") }, true);
}

/** "Put back what the last choice moved aside": every file that choice named `.aside-<undo>` goes back to its place,
 * and whatever stands there now is itself moved aside (as `.aside-<stamp>`), one file at a time. The database's log
 * and shared memory go back before the database, so the database is never in place without them. */
function putBack(dataDir: string, undo: number, stamp: number): string {
  const db = registryDbPath(dataDir);
  const files = [`${db}-wal`, `${db}-shm`, `${db}-journal`, db, join(dataDir, REGISTRY_GENERATION_FILE), ...FILES.map((file) => join(dataDir, `${file}.json`))];
  let moved = 0;
  for (const file of files) {
    const suffix = file.startsWith(`${db}-`) ? file.slice(db.length) : "";
    const base = suffix ? db : file;
    const was = `${asidePath(base, undo)}${suffix}`, now = `${asidePath(base, stamp)}${suffix}`;
    if (!existsSync(was)) continue;
    if (existsSync(file) && !existsSync(now)) renameWithRetry(file, now);
    renameWithRetry(was, file);
    moved++;
  }
  return `Put back ${moved} file${moved === 1 ? "" : "s"} the last choice had moved aside; what stood in their place is beside them, named .aside.`;
}

/** The steps of one choice. Each step looks at what is there, so running them again after an interruption finishes the
 * choice instead of repeating it. Returns what it did, in one sentence. */
function carryOut(dataDir: string, stop: RegistryStop): string {
  const applying = stop.applying!;
  const { choice, stamp } = applying;
  const db = registryDbPath(dataDir);
  if (choice === "put-back") {
    if (applying.undo === undefined) throw new Error("nothing was named to put back");
    return putBack(dataDir, applying.undo, stamp);
  }
  if (choice === "keep-rows") {
    acceptDatabase(dataDir, stamp, stop.reason);
    return "Kept the conversations as the database holds them; the next start writes the bot and room files to match.";
  }
  if (choice === "restore-copy") {
    const copy = applying.copy;
    if (!copy) throw new Error("no saved copy was chosen");
    const moved = existsSync(asidePath(db, stamp));
    if (!moved && !flippedIdentity(copy)) throw new Error("the saved copy is no longer sound");
    moveDatabaseAside(dataDir, stamp);
    const beside = databaseSidecars(dataDir);
    if (beside.length) throw new Error(`a database log is still beside ${REGISTRY_DB} and could not be moved aside`);
    if (!existsSync(db)) placeCopy(copy, db, stamp);
    acceptDatabase(dataDir, stamp, "restore-copy");
    return `Put back the saved copy ${copy}; the database it replaced is at ${asidePath(db, stamp)}.`;
  }
  if (choice === "before-rows") {
    setDatabaseAside(dataDir, stamp);
    for (const file of FILES) {
      const before = join(dataDir, `${file}.before-rows.json`), live = join(dataDir, `${file}.json`);
      if (!existsSync(before)) continue;
      moveFileAside(live, stamp);
      if (!existsSync(live)) placeCopy(before, live, stamp);
    }
    return "Put back the bot and room files from before the move to the database; what they replaced is beside them, named .aside.";
  }
  setDatabaseAside(dataDir, stamp);
  for (const file of FILES) {
    const live = join(dataDir, `${file}.json`);
    const now = readList(live);
    if (now === null || now === "unreadable" || !now.list.some(marked)) continue;
    if (!existsSync(asidePath(live, stamp))) copyFileSync(live, asidePath(live, stamp));
    writeFileAtomic(live, JSON.stringify(now.list.map(({ threadsIn: _threadsIn, ...record }) => record)), { mode: 0o600 });
  }
  return "Kept only the conversations written inside the bot and room files; the database and the files as they were are beside them, named .aside.";
}

/**
 * Applies `choice` against the stop recorded in `dataDir`. Refuses (throws, having changed nothing) when no stop is
 * recorded, when the stop does not offer the choice, or when the choice can no longer work. The stop is marked first,
 * so an interruption is finished by `resumeRegistryRecovery`, and cleared last: a choice acts once.
 */
export function applyRegistryRecovery(dataDir: string, choice: RegistryRecoveryChoiceId, options: { stopId?: string; now?: () => number; dated?: boolean } = {}): string {
  const stop = readRegistryStop(dataDir);
  if (!stop) throw new Error("this folder has not stopped, so there is nothing to recover");
  if (options.stopId !== undefined && options.stopId !== stop.id) throw new Error("the choice was made for an earlier stop of this folder");
  const stamp = Math.floor((options.now ?? Date.now)());
  if (stop.applying && choice === "put-back" && stop.applying.choice !== "put-back") {
    // The one choice that may cut in on a started one: it undoes it. Only when the record offers it.
    if (!stop.choices.includes("put-back")) throw new Error(`"put-back" is not possible for this stop`);
    stop.applying = { choice, stamp, undo: stop.applying.stamp };
    writeRegistryStop(dataDir, stop);
  } else if (!stop.applying && choice === "put-back") {
    // An older set, which no stop offers as a choice: only when asked for by name with its date in view (the doctor),
    // and only the set this stop recorded.
    if (!options.dated || stop.asideAt === undefined || stop.asideAt !== olderAsideSet(dataDir, stop.reason)) throw new Error(`"put-back" is not possible for this stop`);
    stop.applying = { choice, stamp, undo: stop.asideAt };
    writeRegistryStop(dataDir, stop);
  } else if (!stop.applying) {
    if (!stop.choices.includes(choice) || !offeredChoices(dataDir, stop.reason).includes(choice)) throw new Error(`"${choice}" is not possible for this stop`);
    const copy = choice === "restore-copy" ? restorableCopy(dataDir) ?? undefined : undefined;
    const undo = choice === "put-back" ? lastAsideStamp(dataDir) ?? undefined : undefined;
    stop.applying = { choice, stamp, ...(copy ? { copy } : {}), ...(undo !== undefined ? { undo } : {}) };
    writeRegistryStop(dataDir, stop);
  } else if (stop.applying.choice !== choice) {
    throw new Error(`"${stop.applying.choice}" was chosen for this stop and has started; it is finished first`);
  }
  const did = carryOut(dataDir, stop);
  clearRegistryStop(dataDir);
  return did;
}

/** Whether a record's started choice is one this folder could have started: the stop offered it (or it is the undo of a
 * started one), and the folder is flipped or holds what that choice already moved aside. A record that fails this was
 * not left by the app, and is never carried out. */
function startedHere(dataDir: string, stop: RegistryStop): boolean {
  const applying = stop.applying!;
  if (applying.choice === "put-back" ? applying.undo === undefined : !stop.choices.includes(applying.choice)) return false;
  if (folderState(dataDir).flipped) return true;
  try { return readdirSync(dataDir).some((name) => name.includes(`.aside-${applying.stamp}`)); } catch { return false; }
}

/** Finishes a choice that had started and was interrupted. Returns what it did, or null when none had started. A record
 * naming a choice this folder cannot have started is dropped, with nothing changed. */
export function resumeRegistryRecovery(dataDir: string, log: (line: string) => void = () => {}): string | null {
  const stop = readRegistryStop(dataDir);
  if (!stop?.applying) return null;
  if (!startedHere(dataDir, stop)) {
    log(`[registry-recovery] ${REGISTRY_DB}'s stop record names a started choice ("${stop.applying.choice}") that this folder did not start; it was dropped and nothing was changed`);
    clearRegistryStop(dataDir);
    return null;
  }
  return applyRegistryRecovery(dataDir, stop.applying.choice);
}

/** After a started choice could not be finished: the record keeps the choice (a later start tries again) and offers
 * its undo when what it moved aside is there. Returns the record as it now is. */
export function noteUnfinishedChoice(dataDir: string, why: string): RegistryStop | null {
  const stop = readRegistryStop(dataDir);
  if (!stop?.applying) return null;
  const undo = stop.applying.choice !== "put-back" && existsSync(asidePath(registryDbPath(dataDir), stop.applying.stamp));
  const others = stop.choices.filter((choice) => choice !== "put-back");
  const next: RegistryStop = { ...stop, detail: why, choices: undo ? ["put-back", ...others] : others, repeats: (stop.repeats ?? 0) + 1 };
  writeRegistryStop(dataDir, next);
  return next;
}
