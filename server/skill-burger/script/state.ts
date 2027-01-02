// Paused script runs, one sealed file each, found by the run's id. Security invariant, as for step-list runs
// (run-state.ts): a resume is taken once (the file is moved aside before the run goes on, so two resumes of one pause
// never both run its side effects), only by the bot that started it, and only within a day. A saved run's bytes are JSON
// psychoscript trusts for everything but the program's own code, and the journal answers steps on a replay, so the whole
// record (bytes, journal, args, owner, program) is sealed with a key kept beside the runs, and a record whose seal
// doesn't match is never resumed.
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { Json } from "psychoscript";

import { writeFileAtomic } from "../../atomic.ts";
import { createRunStore, publishIfAbsent, recoverSealKey, type LeaseOptions } from "../run-lease.ts";
import type { JournalEntry, Waiting } from "./run.ts";

export const SCRIPT_RUN_TTL_MS = 24 * 60 * 60_000;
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

export function createScriptRuns(dir: string, now: () => number = Date.now, options: LeaseOptions = {}) {
  let key: Buffer | null = null;
  const path = join(dir, KEY_FILE);
  const readKey = (): Buffer | null => {
    if (key) return key;
    try {
      const kept = readFileSync(path);
      return kept.length === 32 ? (key = kept) : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  };
  const seal = (body: Buffer) => {
    if (!readKey()) {
      recoverSealKey(dir, options, {}, true);
      if (!readKey()) {
        const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
        writeFileAtomic(temporary, randomBytes(32), { mode: 0o600 });
        publishIfAbsent(temporary, path);
      }
    }
    const signingKey = readKey();
    if (!signingKey) throw new Error("Invalid script run seal key");
    return Buffer.concat([createHmac("sha256", signingKey).update(body).digest(), body]);
  };
  const open = (sealed: Buffer): ScriptRun | null => {
    if (sealed.length <= MAC_BYTES) return null;
    const signingKey = readKey();
    if (!signingKey) return null;
    const body = sealed.subarray(MAC_BYTES);
    if (!timingSafeEqual(createHmac("sha256", signingKey).update(body).digest(), sealed.subarray(0, MAC_BYTES))) return null;
    return JSON.parse(body.toString("utf8")) as ScriptRun;
  };
  return createRunStore<ScriptRun>(dir, now, options, {
    extension: "run",
    encode: (state) => seal(Buffer.from(JSON.stringify(state), "utf8")),
    decode: open,
    minTtl: SCRIPT_RUN_TTL_MS,
    ttl: () => SCRIPT_RUN_TTL_MS,
  });
}
export type ScriptRuns = ReturnType<typeof createScriptRuns>;

export const journalOf = (entries: Record<string, JournalEntry>) => new Map(Object.entries(entries));
export const journalRecord = (journal: Map<string, JournalEntry>): Record<string, JournalEntry> => Object.fromEntries(journal);
export type { Json };
