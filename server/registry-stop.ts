// A flipped folder (docs/design/threads-in-sqlite.md, section 4 (c2)) that cannot safely load stops the start instead
// of loading no threads. There are two kinds of stop:
// - "try again": the database is busy, the folder cannot be written, the disk is full, or something unexpected failed.
//   Nothing is wrong with the data, no recovery choice is offered, and the process exits with REGISTRY_RETRY_EXIT_CODE
//   so a service manager starts it again.
// - "needs a choice": the database is missing or damaged, or the folder's own evidence says the rows are older than
//   the files. The process exits with REGISTRY_STOP_EXIT_CODE; a person picks one of the choices that can work here.
// Either way the stop is written to registry-stop.json: a small control file (never a person's data) that names the
// reason and the choices offered, under an id. A choice is applied only against the stop it answers, so nothing left
// in an environment or a script can act on a later stop, or on a folder that never stopped.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "./atomic.ts";

export const REGISTRY_STOP_FILE = "registry-stop.json";
/** The start stopped and a person must choose; a service manager should not start it again by itself. */
export const REGISTRY_STOP_EXIT_CODE = 78;
/** The start stopped on something that passes (busy, read-only, no space); starting again is the fix. */
export const REGISTRY_RETRY_EXIT_CODE = 74;

export const REGISTRY_RECOVERY_CHOICES = ["put-back", "restore-copy", "before-rows", "take-inline", "keep-rows"] as const;
export type RegistryRecoveryChoiceId = (typeof REGISTRY_RECOVERY_CHOICES)[number];
export const isRecoveryChoice = (value: unknown): value is RegistryRecoveryChoiceId => REGISTRY_RECOVERY_CHOICES.includes(value as RegistryRecoveryChoiceId);

const RETRY_REASONS = ["busy", "read_only", "no_space", "unexpected"] as const;
const CHOICE_REASONS = ["records_unreadable", "db_missing", "db_damaged", "db_newer_version", "db_not_flipped", "missing_active_thread", "newer_record", "newer_generation"] as const;
export type RegistryStopReason = (typeof RETRY_REASONS)[number] | (typeof CHOICE_REASONS)[number];
const REASONS: readonly string[] = [...RETRY_REASONS, ...CHOICE_REASONS];

/** Whether starting again is the whole fix: nothing is wrong with the data. */
export const retryReason = (reason: RegistryStopReason): boolean => (RETRY_REASONS as readonly string[]).includes(reason);

/** An unexpected error that comes back on this many starts in a row is not passing: the start then stops like one that
 * needs a person (exit 78, no service restart), with no choice offered, instead of being started again for ever. */
export const UNEXPECTED_STARTS_BEFORE_STOP = 3;
type Counted = Pick<RegistryStop, "reason"> & { repeats?: number };
/** Whether this stop is one a service should start again from (exit 74). */
export const startAgain = (stop: Counted): boolean => retryReason(stop.reason) && !(stop.reason === "unexpected" && (stop.repeats ?? 1) >= UNEXPECTED_STARTS_BEFORE_STOP);
export const stopExitCode = (stop: Counted): number => (startAgain(stop) ? REGISTRY_RETRY_EXIT_CODE : REGISTRY_STOP_EXIT_CODE);

/** Thrown when a flipped folder cannot safely load. The Store lets it through instead of loading an empty roster. */
export class RegistryLoadError extends Error {
  override name = "RegistryLoadError";
  readonly reason: RegistryStopReason;
  /** One plain sentence without a full stop: what was found. Never a file's contents. */
  readonly detail: string;
  /** For "newer_record" and "newer_generation": how many changes the database is behind. */
  readonly gap?: number;

  constructor(reason: RegistryStopReason, detail: string, gap?: number) {
    super(detail);
    this.reason = reason;
    this.detail = detail;
    if (gap !== undefined) this.gap = gap;
  }
}

/** A saved record the Store can start from: an object with a non-empty string id, for a room a memberIds list of
 * strings, and a tasks list whose entries carry a threadId when one is saved, all of which the Store reads before
 * anything else can repair them. Anything else is unreadable, not a roster. */
export function rosterRecordOk(entry: unknown, room = false): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const record = entry as { id?: unknown; memberIds?: unknown; tasks?: unknown; dm?: unknown };
  if (typeof record.id !== "string" || !record.id) return false;
  if (room && !(Array.isArray(record.memberIds) && record.memberIds.every((id) => typeof id === "string"))) return false;
  if (record.tasks === undefined || record.tasks === null || (room && record.dm)) return true;
  return Array.isArray(record.tasks) && record.tasks.every((task) =>
    Boolean(task) && typeof task === "object" && !Array.isArray(task)
    && typeof (task as { threadId?: unknown }).threadId === "string" && Boolean((task as { threadId: string }).threadId));
}

/** A registry's list, or an empty one when it cannot be read: an unreadable file must never read as "every bot was
 * deleted", so the Store notes that nothing was loaded. A flipped folder's stop is never swallowed: it ends the start. */
export function rosterOrEmpty<T>(load: () => T[], room = false): { list: T[]; loaded: boolean; missing?: true } {
  try {
    const list = load();
    // Valid JSON of the wrong shape is unreadable, not a roster: handing the original value back as the list
    // crashed the Store spreading it, on every restart until the file was fixed by hand. A record with no id
    // crashed it the same way, on the path that names the bot's folder from that id.
    if (!Array.isArray(list) || list.some((entry) => !rosterRecordOk(entry, room))) {
      console.warn("store: the saved roster is not a list of records; starting with an empty roster and refusing to overwrite the file");
      return { list: [], loaded: false };
    }
    return { list, loaded: true };
  } catch (error) {
    if (error instanceof RegistryLoadError) throw error;
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return { list: [], loaded: false, missing: true };
    return { list: [], loaded: false };
  }
}

export interface RegistryStop {
  /** Names this stop: a choice is applied only when it comes with this id. */
  id: string;
  at: string;
  reason: RegistryStopReason;
  detail: string;
  gap?: number;
  /** The choices that can work on this folder now; empty for a "try again" stop. */
  choices: RegistryRecoveryChoiceId[];
  /** A choice a person made and that has started: a start that finds it finishes it before anything opens. */
  applying?: { choice: RegistryRecoveryChoiceId; stamp: number; copy?: string; undo?: number };
  /** For an "unexpected" stop: how many starts in a row ended with an unexpected error, the same or another. */
  repeats?: number;
  /** For a missing database: the moment of the newest set an earlier, finished choice moved aside, when there is one.
   * Putting it back is not offered as a choice (it may be weeks old); the line names it, dated, for the doctor. */
  asideAt?: number;
  /** The last choice asked for this stop that could not be applied (nothing was changed), for the page that asked. */
  failed?: { choice: RegistryRecoveryChoiceId; detail: string; at: string };
}

export const registryStopPath = (dataDir: string): string => join(dataDir, REGISTRY_STOP_FILE);

export function readRegistryStop(dataDir: string): RegistryStop | null {
  const file = registryStopPath(dataDir);
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<RegistryStop> | null;
    if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !raw.id || typeof raw.reason !== "string" || !REASONS.includes(raw.reason)) return null;
    const applying = raw.applying && isRecoveryChoice(raw.applying.choice) && Number.isFinite(raw.applying.stamp)
      ? { choice: raw.applying.choice, stamp: raw.applying.stamp, ...(typeof raw.applying.copy === "string" ? { copy: raw.applying.copy } : {}), ...(Number.isFinite(raw.applying.undo) ? { undo: raw.applying.undo } : {}) }
      : undefined;
    return {
      id: raw.id,
      at: typeof raw.at === "string" ? raw.at : "",
      reason: raw.reason,
      detail: typeof raw.detail === "string" ? raw.detail : "",
      ...(typeof raw.gap === "number" && Number.isFinite(raw.gap) ? { gap: raw.gap } : {}),
      choices: Array.isArray(raw.choices) ? raw.choices.filter(isRecoveryChoice) : [],
      ...(applying ? { applying } : {}),
      ...(typeof raw.repeats === "number" && Number.isSafeInteger(raw.repeats) && raw.repeats > 0 ? { repeats: raw.repeats } : {}),
      ...(typeof raw.asideAt === "number" && Number.isSafeInteger(raw.asideAt) && raw.asideAt > 0 ? { asideAt: raw.asideAt } : {}),
      ...(raw.failed && isRecoveryChoice(raw.failed.choice) ? { failed: { choice: raw.failed.choice, detail: String(raw.failed.detail ?? ""), at: String(raw.failed.at ?? "") } } : {}),
    };
  } catch {
    return null;
  }
}

export function writeRegistryStop(dataDir: string, stop: RegistryStop): void {
  writeFileAtomic(registryStopPath(dataDir), `${JSON.stringify(stop, null, 2)}\n`, { mode: 0o600 });
}

/** Records a stop. A start that stops again for the same reason with the same choices keeps the record it finds (and
 * its id), so a service that restarts in a loop rewrites nothing. A record that carries a started choice is never
 * replaced: the choice must be finished, or put back, by a later start. An unexpected error is counted, start by start. */
export function noteRegistryStop(dataDir: string, error: RegistryLoadError, choices: readonly RegistryRecoveryChoiceId[], now: () => number = Date.now, asideAt?: number): RegistryStop {
  const was = readRegistryStop(dataDir);
  if (was?.applying) return was;
  const same = was && was.reason === error.reason && was.detail === error.detail && was.gap === error.gap && was.choices.join() === choices.join() && was.asideAt === asideAt;
  if (was && error.reason === "unexpected" && was.reason === "unexpected") {
    // Any unexpected error counts, the same or another: two that alternate are no more passing than one that repeats.
    if (same && (was.repeats ?? 1) >= UNEXPECTED_STARTS_BEFORE_STOP) return was;
    const counted = { ...was, detail: error.detail, repeats: Math.min((was.repeats ?? 1) + 1, UNEXPECTED_STARTS_BEFORE_STOP) };
    writeRegistryStop(dataDir, counted);
    return counted;
  }
  if (same) return was;
  const stop: RegistryStop = {
    id: randomBytes(12).toString("hex"),
    at: new Date(now()).toISOString(),
    reason: error.reason,
    detail: error.detail,
    ...(error.gap !== undefined ? { gap: error.gap } : {}),
    choices: [...choices],
    ...(error.reason === "unexpected" ? { repeats: 1 } : {}),
    ...(asideAt !== undefined ? { asideAt } : {}),
  };
  writeRegistryStop(dataDir, stop);
  return stop;
}

/** The start went through (or a choice was applied): the stop is answered. The control file only, never data. */
export function clearRegistryStop(dataDir: string): void {
  rmSync(registryStopPath(dataDir), { force: true });
}

/** The doctor's name for a choice (the design's fix names). */
export const recoveryFixName = (choice: RegistryRecoveryChoiceId): string => `registry-${choice}`;

/** What restoring an older state always brings with it: said on every choice that does. */
const DELETED_RETURN = "conversations deleted since then come back, empty, because their messages are already gone";
const CHOICE_MEANS: Record<RegistryRecoveryChoiceId, string> = {
  "put-back": "undo the choice that could not be finished: put back the database it moved aside; nothing else changes, and the start may ask again",
  "keep-rows": "start with the conversations the database holds; conversations made after it was last saved are not shown",
  "restore-copy": `put back the newest saved copy of the database; conversations made after that copy are not shown, and ${DELETED_RETURN}`,
  "before-rows": `go back to the conversations as they were before this folder moved to the database; everything since is not shown, and ${DELETED_RETURN}`,
  "take-inline": `start with only the conversations written inside bots.json and groups.json; the others are not shown, and ${DELETED_RETURN}`,
};

const RETRY_ADVICE: Record<(typeof RETRY_REASONS)[number], string> = {
  busy: "Another program is using it; close that program",
  read_only: "Make the data folder writable for the user the server runs as",
  no_space: "Free some disk space",
  unexpected: "If it keeps happening, send the server log to support",
};

/** The one line the server prints, last in its log, when it stops. */
export function registryStopLine(stop: Pick<RegistryStop, "reason" | "detail" | "choices" | "repeats" | "asideAt">): string {
  // Not a choice the stop offers, since the set may be old: named with its date, for a person at a terminal.
  const older = stop.asideAt === undefined ? "" : ` An earlier choice moved a database aside on ${new Date(stop.asideAt).toISOString().slice(0, 10)}: "openmausbot doctor --data --recover ${recoveryFixName("put-back")}" puts back the conversations as they were on that date; newer ones are not shown.`;
  const head = `OpenMausBot startup failed: ${stop.detail}.`;
  if (retryReason(stop.reason) && !startAgain(stop)) {
    return `${head} This happened on ${stop.repeats} starts in a row, so OpenMausBot is not started again by itself. Nothing was changed and no data was touched. Send the server log to support; start OpenMausBot again once the cause is fixed.`;
  }
  if (retryReason(stop.reason)) {
    return `${head} Nothing is wrong with your data and nothing was changed. ${RETRY_ADVICE[stop.reason as (typeof RETRY_REASONS)[number]]}, then start OpenMausBot again.`;
  }
  if (stop.reason === "db_newer_version") return `${head} Nothing was changed. Install the newer OpenMausBot version this folder was last used with.`;
  if (stop.reason === "records_unreadable") {
    return `${head} Nothing was changed. With the server stopped, run "openmausbot doctor --data --fix" (it puts back a whole copy when an interrupted save left one), or put the file back from a backup.`;
  }
  if (!stop.choices.length) return `${head} Nothing was changed. No saved copy is in this folder to go back to: put the data folder back from a backup, or contact support.${older}`;
  const offers = stop.choices.map((choice) => `"openmausbot doctor --data --recover ${recoveryFixName(choice)}" (${CHOICE_MEANS[choice]})`).join("; or ");
  return `${head} Nothing was changed. With the server stopped, choose one: ${offers}. Whatever a choice replaces is moved aside in the data folder, never deleted.${older}`;
}
