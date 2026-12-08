// Evidence and flip-gate history for thread rows (docs/design/threads-in-sqlite.md, section 4 (c1)):
// Kept in `registry-history.json` (0600, atomic write) beside `registry.db`, OUTSIDE the disposable SQLite database so
// `flipBlocked` and load-compare history survive registry.db rebuilds, upgrades, and replacements.
// Privacy invariant: carries only fixed codes, counts, UTC dates, timestamps, booleans, and version strings — never any
// bot name, thread title, file path, or error message text.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "./atomic.ts";

export const REGISTRY_HISTORY_FILE = "registry-history.json";
export const MAX_START_RECORDS = 30;
export const VERIFY_DAYS_RETENTION = 14;
export const FLIP_UNBLOCK_CLEAN_STARTS = 3;
export const FLIP_UNBLOCK_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export type LoadCompareResult = "clean" | "behind" | "wrong" | "skipped";

export interface LoadCompareCounts {
  compared: number;
  mismatches: number;
  missing: number;
  extra: number;
  order: number;
  listOrder: number;
}

export interface StartRecord {
  at: number;
  version: string;
  cleanStop: boolean;
  loadCompare: { result: LoadCompareResult } & LoadCompareCounts;
}

export interface DayVerifySummary {
  day: string;
  passes: number;
  clean: number;
  mismatches: number;
}

export interface WrongRecord {
  at: number;
  source: "load_compare" | "verifier";
  version: string;
  counts: LoadCompareCounts;
}

export interface FlipRecord {
  at: number;
  durationMs: number;
  threadsBefore: number;
  threadsAfter: number;
}

export interface RegistryHistory {
  v: 1;
  flipBlocked: boolean;
  flipBlockedReason: "load_compare" | "verifier" | null;
  flipBlockedAt: number | null;
  cleanStartsSinceWrong: number;
  starts: StartRecord[];
  verifyDays: DayVerifySummary[];
  lastWrong: WrongRecord | null;
  flip: FlipRecord | null;
  lastCleanStop: boolean;
}

export interface RegistryHistoryHealth {
  flipBlocked: boolean;
  flipBlockedReason: "load_compare" | "verifier" | null;
  flipBlockedAt: number | null;
  cleanStartsSinceWrong: number;
  startsCount: number;
  lastLoadCompare: LoadCompareResult | null;
  lastLoadCompareAt: number | null;
  cleanStarts: number;
  behindStarts: number;
  wrongStarts: number;
  behindAfterCleanStop: number;
  lastWrongAt: number | null;
  verifyDays14: { passes: number; clean: number; mismatches: number };
  flipped: boolean;
}

export const emptyLoadCompareCounts = (): LoadCompareCounts => ({
  compared: 0,
  mismatches: 0,
  missing: 0,
  extra: 0,
  order: 0,
  listOrder: 0,
});

export function emptyRegistryHistory(): RegistryHistory {
  return {
    v: 1,
    flipBlocked: false,
    flipBlockedReason: null,
    flipBlockedAt: null,
    cleanStartsSinceWrong: 0,
    starts: [],
    verifyDays: [],
    lastWrong: null,
    flip: null,
    lastCleanStop: false,
  };
}

export const registryHistoryPath = (dataDir: string): string => join(dataDir, REGISTRY_HISTORY_FILE);

export function readRegistryHistory(dataDir: string): RegistryHistory {
  const path = registryHistoryPath(dataDir);
  if (!existsSync(path)) return emptyRegistryHistory();
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<RegistryHistory> | null;
    if (!raw || typeof raw !== "object" || raw.v !== 1) return emptyRegistryHistory();
    return {
      v: 1,
      flipBlocked: raw.flipBlocked === true,
      flipBlockedReason: raw.flipBlockedReason === "load_compare" || raw.flipBlockedReason === "verifier" ? raw.flipBlockedReason : null,
      flipBlockedAt: typeof raw.flipBlockedAt === "number" ? raw.flipBlockedAt : null,
      cleanStartsSinceWrong: typeof raw.cleanStartsSinceWrong === "number" && raw.cleanStartsSinceWrong >= 0 ? raw.cleanStartsSinceWrong : 0,
      starts: Array.isArray(raw.starts) ? raw.starts.slice(-MAX_START_RECORDS) : [],
      verifyDays: Array.isArray(raw.verifyDays) ? raw.verifyDays.slice(-VERIFY_DAYS_RETENTION) : [],
      lastWrong: raw.lastWrong && typeof raw.lastWrong === "object" ? raw.lastWrong : null,
      flip: raw.flip && typeof raw.flip === "object" ? raw.flip : null,
      lastCleanStop: raw.lastCleanStop === true,
    };
  } catch {
    return emptyRegistryHistory();
  }
}

export function writeRegistryHistory(dataDir: string, history: RegistryHistory): void {
  try {
    writeFileAtomic(registryHistoryPath(dataDir), `${JSON.stringify(history, null, 2)}\n`, { mode: 0o600, durable: false });
  } catch {
    // History persistence must never break normal server operation.
  }
}

function utcDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

function pruneVerifyDays(days: DayVerifySummary[], now: number): DayVerifySummary[] {
  const cutoff = utcDay(now - (VERIFY_DAYS_RETENTION - 1) * 24 * 60 * 60 * 1000);
  return days.filter((d) => d.day >= cutoff).slice(-VERIFY_DAYS_RETENTION);
}

/** Records a start + its load-compare outcome. Updates `flipBlocked` and `cleanStartsSinceWrong` per v5 rules:
 * - `"wrong"` sets `flipBlocked = true` and resets `cleanStartsSinceWrong = 0`.
 * - `"clean"` increments `cleanStartsSinceWrong`, and clears `flipBlocked` ONLY when `cleanStartsSinceWrong >= 3`
 *   AND at least 7 days have elapsed since the last `"wrong"` / block.
 * - Also marks `lastCleanStop = false` for the newly running process (set back to `true` on clean close). */
export function recordRegistryStart(
  dataDir: string,
  entry: { version: string; result: LoadCompareResult; counts: LoadCompareCounts; now?: number },
): RegistryHistory {
  const now = entry.now ?? Date.now();
  const history = readRegistryHistory(dataDir);
  const cleanStop = history.lastCleanStop;
  history.lastCleanStop = false;

  history.starts.push({
    at: now,
    version: entry.version,
    cleanStop,
    loadCompare: { result: entry.result, ...entry.counts },
  });
  if (history.starts.length > MAX_START_RECORDS) {
    history.starts = history.starts.slice(-MAX_START_RECORDS);
  }

  if (entry.result === "wrong") {
    history.flipBlocked = true;
    history.flipBlockedReason = "load_compare";
    history.flipBlockedAt = now;
    history.cleanStartsSinceWrong = 0;
    history.lastWrong = { at: now, source: "load_compare", version: entry.version, counts: { ...entry.counts } };
  } else if (entry.result === "clean") {
    history.cleanStartsSinceWrong += 1;
    if (history.flipBlocked) {
      const blockedSince = Math.max(history.lastWrong?.at ?? 0, history.flipBlockedAt ?? 0);
      if (history.cleanStartsSinceWrong >= FLIP_UNBLOCK_CLEAN_STARTS && now - blockedSince >= FLIP_UNBLOCK_DAYS_MS) {
        history.flipBlocked = false;
        history.flipBlockedReason = null;
        history.flipBlockedAt = null;
      }
    }
  }

  writeRegistryHistory(dataDir, history);
  return history;
}

/** Records one verifier pass into the 14-day UTC daily buckets, and sets `flipBlocked` when any mismatch occurred. */
export function recordRegistryVerifyPass(
  dataDir: string,
  entry: { version: string; differed: number; counts: LoadCompareCounts; now?: number },
): RegistryHistory {
  const now = entry.now ?? Date.now();
  const history = readRegistryHistory(dataDir);
  const day = utcDay(now);
  let bucket = history.verifyDays.find((d) => d.day === day);
  if (!bucket) {
    bucket = { day, passes: 0, clean: 0, mismatches: 0 };
    history.verifyDays.push(bucket);
  }
  bucket.passes += 1;
  if (entry.differed === 0) {
    bucket.clean += 1;
  } else {
    bucket.mismatches += entry.differed;
    history.flipBlocked = true;
    history.flipBlockedReason = "verifier";
    history.flipBlockedAt = now;
    history.cleanStartsSinceWrong = 0;
    history.lastWrong = { at: now, source: "verifier", version: entry.version, counts: { ...entry.counts } };
  }
  history.verifyDays = pruneVerifyDays(history.verifyDays, now);
  writeRegistryHistory(dataDir, history);
  return history;
}

/** Marks that the server shut down cleanly so the next start knows whether a `"behind"` result followed a clean stop. */
export function markRegistryCleanStop(dataDir: string): void {
  const history = readRegistryHistory(dataDir);
  if (history.lastCleanStop) return;
  history.lastCleanStop = true;
  writeRegistryHistory(dataDir, history);
}

/** Records a completed flip (populated by stage d). */
export function recordRegistryFlip(dataDir: string, record: FlipRecord): RegistryHistory {
  const history = readRegistryHistory(dataDir);
  history.flip = record;
  writeRegistryHistory(dataDir, history);
  return history;
}

/** Compact, privacy-safe summary attached to `cloud-health.ts` under `threadRows.history`. */
export function summarizeRegistryHistory(history: RegistryHistory, now = Date.now()): RegistryHistoryHealth {
  let cleanStarts = 0, behindStarts = 0, wrongStarts = 0, behindAfterCleanStop = 0;
  for (const s of history.starts) {
    if (s.loadCompare.result === "clean") cleanStarts++;
    else if (s.loadCompare.result === "behind") {
      behindStarts++;
      if (s.cleanStop) behindAfterCleanStop++;
    } else if (s.loadCompare.result === "wrong") wrongStarts++;
  }
  const recentDays = pruneVerifyDays(history.verifyDays, now);
  let passes = 0, clean = 0, mismatches = 0;
  for (const d of recentDays) {
    passes += d.passes;
    clean += d.clean;
    mismatches += d.mismatches;
  }
  const last = history.starts.at(-1) ?? null;
  return {
    flipBlocked: history.flipBlocked,
    flipBlockedReason: history.flipBlockedReason,
    flipBlockedAt: history.flipBlockedAt,
    cleanStartsSinceWrong: history.cleanStartsSinceWrong,
    startsCount: history.starts.length,
    lastLoadCompare: last?.loadCompare.result ?? null,
    lastLoadCompareAt: last?.at ?? null,
    cleanStarts,
    behindStarts,
    wrongStarts,
    behindAfterCleanStop,
    lastWrongAt: history.lastWrong?.at ?? null,
    verifyDays14: { passes, clean, mismatches },
    flipped: history.flip !== null,
  };
}
