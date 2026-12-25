// The diagnose read's `move` window (asked only by the Admin, server/cloud-diagnose.ts): how many of the files a move of this
// Cloud's files to another server unpacked, and that nothing has changed since, are empty or all NUL. A move unpacks each file
// with its own mtime (tar restores it), so only its ctime says when it reached this disk; a file written or changed since has a
// later ctime and is never counted.
// Counts only, by fixed kinds from a fixed list of name endings: an operator can tell whether to look closer without anything a
// customer wrote leaving the Cloud. Never a name, a path or a hash of one, never a byte of what a file holds (a read says only
// whether every byte it read was NUL).
import { constants } from "node:fs";
import { open } from "node:fs/promises";

/** The longest window asked about: a move's copy and switch take hours at most. */
export const MOVE_WINDOW_MAX_MS = 24 * 60 * 60_000;
/** The shortest: never so narrow that the counts describe one file. */
export const MOVE_WINDOW_MIN_MS = 60_000;
/** The oldest window asked about. */
export const MOVE_WINDOW_MAX_AGE_MS = 400 * 24 * 60 * 60_000;
/** The NUL check reads at most this many bytes of a file (the whole of a smaller one, the head of a larger one), at most
 * MOVE_NUL_MAX_FILES files and MOVE_NUL_MAX_BYTES in all. */
export const MOVE_NUL_MAX_FILE_BYTES = 64 * 1024;
export const MOVE_NUL_MAX_FILES = 2_000;
export const MOVE_NUL_MAX_BYTES = 32 * 1024 * 1024;

export interface MoveWindow { since: number; until: number }
export type MoveKind = "json" | "sqlite" | "log" | "text" | "other";
export const MOVE_KINDS: readonly MoveKind[] = ["json", "sqlite", "log", "text", "other"];
export type KindCounts = Record<MoveKind, number>;
export interface MoveDamage {
  since: number;
  until: number;
  /** The walk stopped at a budget before it saw everything: the counts are a lower bound. */
  partial: boolean;
  /** Regular files whose ctime is inside the window: unpacked by the move and not changed since. */
  inWindow: number;
  /** Of those, zero bytes long, by kind. */
  empty: KindCounts;
  /** Of those, at most MOVE_NUL_MAX_FILE_BYTES long and every byte NUL, by kind. */
  nulFilled: KindCounts;
  /** Of those, longer, and the first MOVE_NUL_MAX_FILE_BYTES all NUL, by kind (a database whose header is all NUL is damaged). */
  nulHead: KindCounts;
  /** Non-empty files the NUL check read; those it could not read; those its caps or the walk's budget left unread. */
  nulChecked: number;
  nulUnread: number;
  nulSkipped: number;
}

/**
 * The `moveSince` and `moveUntil` of a diagnose read, in epoch milliseconds: null when neither is given, "invalid" when the pair
 * is not a window in the past from MOVE_WINDOW_MIN_MS to MOVE_WINDOW_MAX_MS long and at most MOVE_WINDOW_MAX_AGE_MS old.
 */
export function parseMoveWindow(since: string | null, until: string | null, now: number): MoveWindow | null | "invalid" {
  if (since === null && until === null) return null;
  if (since === null || until === null || !/^\d{1,15}$/.test(since) || !/^\d{1,15}$/.test(until)) return "invalid";
  const from = Number(since), to = Number(until);
  if (to > now || to - from < MOVE_WINDOW_MIN_MS || to - from > MOVE_WINDOW_MAX_MS || now - from > MOVE_WINDOW_MAX_AGE_MS) return "invalid";
  return { since: from, until: to };
}

// A database's -wal, -shm and -journal are often empty by design: `other`, so `sqlite` counts the databases themselves.
const KINDS: ReadonlyArray<[RegExp, MoveKind]> = [
  [/\.json$/i, "json"],
  [/\.(db|sqlite|sqlite3)$/i, "sqlite"],
  [/\.(jsonl|ndjson|log)$/i, "log"],
  [/\.(md|txt|csv|yaml|yml|toml)$/i, "text"],
];
/** A file's kind, from its name's ending only. */
export const moveKind = (name: string): MoveKind => KINDS.find(([pattern]) => pattern.test(name))?.[1] ?? "other";
const counts = (): KindCounts => ({ json: 0, sqlite: 0, log: 0, text: 0, other: 0 });

/** Whether every byte of a file's first `length` bytes is NUL, read into `buffer`: null when it is not a regular file any more, is
 * shorter than that now, or cannot be read. Never follows a link and never waits on a FIFO swapped in for the file. */
export type ReadHeadNul = (path: string, length: number, buffer: Buffer) => Promise<boolean | null>;
export const nodeReadHeadNul: ReadHeadNul = async (path, length, buffer) => {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    if (!(await handle.stat()).isFile()) return null;
    let read = 0;
    while (read < length) {
      const { bytesRead } = await handle.read(buffer, read, length - read, read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    if (read < length) return null;
    for (let i = 0; i < length; i++) if (buffer[i] !== 0) return false;
    return true;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
};

/** The tally the walk keeps for a window: `note` each regular file it sees; `result` once it is done. */
export function moveDamageTally(window: MoveWindow, readHeadNul: ReadHeadNul = nodeReadHeadNul) {
  const damage: MoveDamage = { since: window.since, until: window.until, partial: false, inWindow: 0, empty: counts(), nulFilled: counts(), nulHead: counts(),
    nulChecked: 0, nulUnread: 0, nulSkipped: 0 };
  const buffer = Buffer.alloc(MOVE_NUL_MAX_FILE_BYTES);
  let readBytes = 0;
  return {
    /** One regular file. `mayRead`: the walk's budget still allows a read. */
    async note(path: string, name: string, stat: { size: number; ctimeMs?: number }, mayRead: () => boolean): Promise<void> {
      const ctime = stat.ctimeMs;
      if (typeof ctime !== "number" || !(ctime >= window.since && ctime <= window.until)) return;
      damage.inWindow += 1;
      const kind = moveKind(name);
      if (stat.size === 0) { damage.empty[kind] += 1; return; }
      const length = Math.min(stat.size, MOVE_NUL_MAX_FILE_BYTES);
      if (damage.nulChecked + damage.nulUnread >= MOVE_NUL_MAX_FILES || readBytes + length > MOVE_NUL_MAX_BYTES || !mayRead()) { damage.nulSkipped += 1; return; }
      readBytes += length;
      const nul = await readHeadNul(path, length, buffer);
      if (nul === null) { damage.nulUnread += 1; return; }
      damage.nulChecked += 1;
      if (nul) (stat.size > MOVE_NUL_MAX_FILE_BYTES ? damage.nulHead : damage.nulFilled)[kind] += 1;
    },
    /** `partial`: the walk stopped at a budget. */
    result: (partial: boolean): MoveDamage => ({ ...damage, partial }),
  };
}
