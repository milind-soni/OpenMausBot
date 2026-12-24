// Paused script runs, one sealed file each, found by the run's id. Security invariant, as for step-list runs
// (run-state.ts): a resume is taken once (the file is moved aside before the run goes on, so two resumes of one pause
// never both run its side effects), only by the bot that started it, and only within a day. A saved run's bytes are JSON
// psychoscript trusts for everything but the program's own code, and the journal answers steps on a replay, so the whole
// record (bytes, journal, args, owner, program) is sealed with a key kept beside the runs, and a record whose seal
// doesn't match is never resumed.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import type { Json } from "psychoscript";

import { writeFileAtomic } from "../../atomic.ts";
import type { JournalEntry, Waiting } from "./run.ts";

export const SCRIPT_RUN_TTL_MS = 24 * 60 * 60_000;
const ID = /^[0-9a-f-]{36}$/;
const KEY_FILE = "seal.key";
const MAC_BYTES = 32;

/** Everything a resume needs. */
export interface ScriptRun {
  id: string;
  name: string;
  botId: string;
  threadId: string;
  /** The program as it ran, so a replay runs this program and not one changed since. */
  source: string;
  args: Record<string, unknown>;
  waiting: Waiting[];
  journal: Record<string, JournalEntry>;
  /** The saved run's bytes, base64. */
  snapshot: string;
  createdAt: number;
}

export function createScriptRuns(dir: string, now: () => number = Date.now) {
  let key: Buffer | null = null;
  const sealKey = (): Buffer => {
    if (key) return key;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, KEY_FILE);
    try {
      const kept = readFileSync(path);
      if (kept.length === 32) return (key = kept);
    } catch {
      // None yet.
    }
    const made = randomBytes(32);
    writeFileAtomic(path, made, { mode: 0o600 });
    return (key = made);
  };
  const file = (id: string) => join(dir, `${id}.run`);
  const seal = (body: Buffer) => Buffer.concat([createHmac("sha256", sealKey()).update(body).digest(), body]);
  const open = (sealed: Buffer): ScriptRun | null => {
    if (sealed.length <= MAC_BYTES) return null;
    const body = sealed.subarray(MAC_BYTES);
    if (!timingSafeEqual(createHmac("sha256", sealKey()).update(body).digest(), sealed.subarray(0, MAC_BYTES))) return null;
    try { return JSON.parse(body.toString("utf8")) as ScriptRun; } catch { return null; }
  };
  const sweep = () => {
    try {
      for (const name of readdirSync(dir)) {
        if (!name.endsWith(".run")) continue;
        const path = join(dir, name);
        if (now() - statSync(path).mtimeMs > SCRIPT_RUN_TTL_MS) rmSync(path, { force: true });
      }
    } catch {
      // Nothing saved yet.
    }
  };
  return {
    save(run: ScriptRun): void {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileAtomic(file(run.id), seal(Buffer.from(JSON.stringify(run), "utf8")), { mode: 0o600 });
      sweep();
    },
    /** The paused run, taken so nobody else can resume it; null when it is gone, too old, another bot's, or changed. */
    take(id: string, botId: string): ScriptRun | null {
      if (!ID.test(id)) return null;
      let sealed: Buffer;
      try { sealed = readFileSync(file(id)); } catch { return null; }
      const seen = open(sealed);
      if (!seen || seen.id !== id || seen.botId !== botId || now() - seen.createdAt > SCRIPT_RUN_TTL_MS) return null;
      const taken = `${file(id)}.taken-${now()}`;
      try {
        renameSync(file(id), taken);
      } catch {
        return null;
      }
      try {
        return open(readFileSync(taken));
      } finally {
        rmSync(taken, { force: true });
      }
    },
    /** Whether a run with this id is a script run saved here (it may still be refused by `take`). */
    has(id: string): boolean {
      if (!ID.test(id)) return false;
      try { return statSync(file(id)).isFile(); } catch { return false; }
    },
  };
}
export type ScriptRuns = ReturnType<typeof createScriptRuns>;

export const journalOf = (entries: Record<string, JournalEntry>) => new Map(Object.entries(entries));
export const journalRecord = (journal: Map<string, JournalEntry>): Record<string, JournalEntry> => Object.fromEntries(journal);
export type { Json };
