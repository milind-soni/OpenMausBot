// What a move of this Cloud's files to another server may have left empty (the diagnose read's `move` window, asked only by the
// Admin, server/cloud-diagnose.ts). A move's copy is unpacked with its files' own times (tar restores each one's mtime), so the
// moment it was written to this disk shows only in its ctime, inside the move's window. Seen Dec 18 2026: a copy whose receiver
// was rebuilt (its power cut) before the kernel wrote what it had unpacked left files zero-length, or the right length and all
// NUL bytes. A file the home itself wrote or changed since has a later ctime, so it is never counted.
// Privacy invariant, as the walk's: counts by fixed kinds (from a fixed list of name endings), never a name, a path or a hash of
// one, never a byte of what a file holds (a read only says whether every byte was NUL).
import { constants } from "node:fs";
import { open } from "node:fs/promises";

/** The longest window asked about: a move's copy and switch take hours at most. */
export const MOVE_WINDOW_MAX_MS = 24 * 60 * 60_000;
/** The oldest window asked about: before this, no move's files are still as unpacked. */
export const MOVE_WINDOW_MAX_AGE_MS = 400 * 24 * 60 * 60_000;
/** The NUL check reads only files of at most this many bytes, at most MOVE_NUL_MAX_FILES of them and MOVE_NUL_MAX_BYTES in all. */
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
  /** Regular files whose ctime is inside the window: unpacked by the move and not changed since. */
  inWindow: number;
  /** Of those, zero bytes long, by kind. */
  empty: KindCounts;
  /** Of those, 1 to MOVE_NUL_MAX_FILE_BYTES bytes long and every byte NUL, by kind. */
  nulFilled: KindCounts;
  /** Files the NUL check read, and those it would have read but its caps (or the walk's budget) left unread. */
  nulChecked: number;
  nulSkipped: number;
}

/**
 * The `moveSince` and `moveUntil` of a diagnose read, in epoch milliseconds: null when neither is given, "invalid" when the pair
 * is not a window in the past at most MOVE_WINDOW_MAX_MS long and at most MOVE_WINDOW_MAX_AGE_MS old (so it never asks for more
 * than one move's worth of files to be looked at).
 */
export function parseMoveWindow(since: string | null, until: string | null, now: number): MoveWindow | null | "invalid" {
  if (since === null && until === null) return null;
  if (since === null || until === null || !/^\d{1,15}$/.test(since) || !/^\d{1,15}$/.test(until)) return "invalid";
  const from = Number(since), to = Number(until);
  if (!(from < to) || to > now || to - from > MOVE_WINDOW_MAX_MS || now - from > MOVE_WINDOW_MAX_AGE_MS) return "invalid";
  return { since: from, until: to };
}

const KINDS: ReadonlyArray<[RegExp, MoveKind]> = [
  [/\.json$/i, "json"],
  [/\.(db|sqlite|sqlite3)(-wal|-shm|-journal)?$/i, "sqlite"],
  [/\.(jsonl|ndjson|log)$/i, "log"],
  [/\.(md|txt|csv|yaml|yml|toml)$/i, "text"],
];
/** A file's kind, from its name's ending only. */
export const moveKind = (name: string): MoveKind => KINDS.find(([pattern]) => pattern.test(name))?.[1] ?? "other";
const counts = (): KindCounts => ({ json: 0, sqlite: 0, log: 0, text: 0, other: 0 });

/** Whether every byte of a file of at most `max` bytes is NUL: read once, never followed through a link; null when unreadable. */
export type ReadAllNul = (path: string, max: number) => Promise<boolean | null>;
export const nodeReadAllNul: ReadAllNul = async (path, max) => {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const buffer = Buffer.alloc(max + 1);
    const { bytesRead } = await handle.read(buffer, 0, max + 1, 0);
    if (bytesRead === 0 || bytesRead > max) return null;
    for (let i = 0; i < bytesRead; i++) if (buffer[i] !== 0) return false;
    return true;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
};

/** The tally the walk keeps for a window: `note` each regular file it sees; `result` once it is done. */
export function moveDamageTally(window: MoveWindow, readAllNul: ReadAllNul = nodeReadAllNul) {
  const damage: MoveDamage = { since: window.since, until: window.until, inWindow: 0, empty: counts(), nulFilled: counts(), nulChecked: 0, nulSkipped: 0 };
  let nulBytes = 0;
  return {
    /** One regular file. `mayRead`: the walk's budget still allows a read. */
    async note(path: string, name: string, stat: { size: number; ctimeMs?: number }, mayRead: () => boolean): Promise<void> {
      const ctime = stat.ctimeMs;
      if (typeof ctime !== "number" || !(ctime >= window.since && ctime <= window.until)) return;
      damage.inWindow += 1;
      const kind = moveKind(name);
      if (stat.size === 0) { damage.empty[kind] += 1; return; }
      if (stat.size > MOVE_NUL_MAX_FILE_BYTES) return;
      if (damage.nulChecked >= MOVE_NUL_MAX_FILES || nulBytes + stat.size > MOVE_NUL_MAX_BYTES || !mayRead()) { damage.nulSkipped += 1; return; }
      damage.nulChecked += 1;
      nulBytes += stat.size;
      if (await readAllNul(path, MOVE_NUL_MAX_FILE_BYTES)) damage.nulFilled[kind] += 1;
    },
    result: (): MoveDamage => damage,
  };
}
