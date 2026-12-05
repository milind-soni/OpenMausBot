// The remote switch for thread rows (docs/design/threads-in-sqlite.md, section 4 (b), "Switch"): announcements/
// thread-rows.json on main, kept like the announcement cards (remote-file.ts: a bundled copy, a disk cache, a download
// from main, off with OMB_DISABLE_ANNOUNCEMENTS). It names the versions that must run with rows off ("*" names every
// version), and holds every flip (stage d). It can only lower what a release does: it never turns rows on, and it is
// read once at start (thread-rows-switch.ts), so a change takes effect at the next start. It reaches desktops, whose
// server gets no shell environment, self-hosted servers and Clouds alike.
// Unlike the announcement cards, it is also refreshed on a timer of its own (startThreadRowsFlagRefresh: within a minute
// of start, then hourly), so a server nobody opens, a Cloud above all, still gets it; a page's ask refreshes it too.
// The request is the same anonymous GET to the same host; a failed one keeps the copy it has. A newly published copy
// that turns rows off for this version is applied at once (registry-dual.ts stops the rows), not only at the next
// start. A published copy must carry an `updatedAt` newer than the bundled one, or it is ignored (remote-file.ts).
import { join } from "node:path";

import bundledJson from "../../announcements/thread-rows.json" with { type: "json" };
import { DATA_DIR } from "../config.ts";
import { RemoteJsonFile, type RemoteFileOptions } from "../announcements/remote-file.ts";

export const THREAD_ROWS_FLAG_FILE = "announcements/thread-rows.json";
export const THREAD_ROWS_FLAG_URL = `https://raw.githubusercontent.com/milind-soni/OpenMausBot/main/${THREAD_ROWS_FLAG_FILE}`;
/** A list of versions and a flag: a few hundred bytes. */
export const THREAD_ROWS_FLAG_MAX_BYTES = 16 * 1024;

export type ThreadRowsFlag = { updatedAt: string; rowsOff: string[]; flipHold: boolean };

const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

/** The flag as published, or why it is refused. Unknown keys are ignored, so a later shape still reads. */
export function parseThreadRowsFlag(value: unknown): { ok: true; value: ThreadRowsFlag; skipped: string[] } | { ok: false; error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, error: "not an object" };
  const raw = value as Record<string, unknown>;
  if (typeof raw.updatedAt !== "string" || !Number.isFinite(Date.parse(raw.updatedAt))) return { ok: false, error: "updatedAt is not a date" };
  if (!Array.isArray(raw.rowsOff)) return { ok: false, error: "rowsOff is not a list" };
  const skipped: string[] = [];
  const rowsOff = raw.rowsOff.filter((entry): entry is string => {
    const ok = typeof entry === "string" && (entry === "*" || VERSION.test(entry));
    if (!ok) skipped.push(`rowsOff entry ${JSON.stringify(entry)}`);
    return ok;
  });
  return { ok: true, value: { updatedAt: raw.updatedAt, rowsOff, flipHold: raw.flipHold === true }, skipped };
}

const parsedBundle = parseThreadRowsFlag(bundledJson);
if (!parsedBundle.ok) throw new Error(`The bundled thread-rows flag is invalid (${parsedBundle.error})`);
export const BUNDLED_THREAD_ROWS_FLAG: ThreadRowsFlag = parsedBundle.value;

export const threadRowsFlagCachePath = (dataDir: string): string => join(dataDir, "providers", "announcements", "thread-rows.json");

export class ThreadRowsFlagStore extends RemoteJsonFile<ThreadRowsFlag> {
  constructor(options: RemoteFileOptions & { bundled?: ThreadRowsFlag }) {
    super(options, {
      name: "thread rows flag",
      url: THREAD_ROWS_FLAG_URL,
      cachePath: threadRowsFlagCachePath(options.dataDir),
      bundled: options.bundled ?? BUNDLED_THREAD_ROWS_FLAG,
      maxBytes: THREAD_ROWS_FLAG_MAX_BYTES,
      parse: (value) => parseThreadRowsFlag(value),
      updatedAt: (flag) => flag.updatedAt,
    });
  }

  /** Whether the copy here says this version runs with rows off. Switched off (OMB_DISABLE_ANNOUNCEMENTS), it says
   * nothing: the bundled copy and the release default decide. */
  rowsOff(version: string): boolean {
    const flag = this.current();
    return flag.rowsOff.includes("*") || flag.rowsOff.includes(version);
  }
}

let store: ThreadRowsFlagStore | undefined;

export function threadRowsFlagStore(): ThreadRowsFlagStore {
  return store ??= new ThreadRowsFlagStore({ dataDir: DATA_DIR });
}

const REFRESH_FIRST_MS = 60_000;
const REFRESH_EVERY_MS = 60 * 60_000;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;

/** Refreshes the flag a random moment in the first minute after start, then hourly (give or take five minutes, at
 * random, so servers started together do not ask together), and calls `refreshed` after each ask (a failed one keeps
 * the copy it had). Idempotent; never keeps the process alive; never throws. */
export function startThreadRowsFlagRefresh(flag: () => ThreadRowsFlagStore = threadRowsFlagStore, random: () => number = Math.random, refreshed: () => void = () => {}): () => void {
  if (refreshTimer) return stopThreadRowsFlagRefresh;
  const next = (delay: number) => {
    refreshTimer = setTimeout(() => {
      void flag().refresh().catch(() => undefined).finally(() => {
        try { refreshed(); } catch {}
        if (refreshTimer) next(REFRESH_EVERY_MS + (random() - 0.5) * 10 * 60_000);
      });
    }, delay);
    refreshTimer.unref?.();
  };
  next(REFRESH_FIRST_MS * random());
  return stopThreadRowsFlagRefresh;
}

export function stopThreadRowsFlagRefresh(): void {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = null;
}
