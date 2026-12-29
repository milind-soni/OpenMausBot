// Who each thread is for (server-private, 0600, never on the wire): decides whose session may answer its cards on a shared workspace.
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";

import { writeFileAtomic } from "./atomic.ts";
import { keepUnreadableAside } from "./unreadable-aside.ts";

const KEY = /^p_[\w-]{22}$/;
const THREAD = /^[\w-]{1,128}$/;
/** What versions with a limit kept: past it they dropped the oldest entry for each new one. */
const OLD_CAP = 50_000;
const RETRY_MS = 5_000;
const CLOSED = "p_closed";
/** Kept as the file's first entry, so an older version that drops entries drops this one before any conversation's. */
const COMPLETE = "owners-complete";
/** Beside the file: who opened what while a start waited and left the file as it was found. */
const WAITED = ".waiting";

/** Security invariant: the starter of a conversation nobody can be shown to own. It has a person key's form and is no
 * person's, so every version that reads it, older ones included, shows the conversation to nobody. */
export function closedKey(threadId: string): string {
  return CLOSED + createHash("sha256").update(`closed:${threadId}`).digest("base64url").slice(0, 16);
}

export const isClosedKey = (person: string | undefined): boolean => person?.startsWith(CLOSED) === true;

interface OneFile {
  state: "missing" | "unreadable" | "ok";
  /** Every conversation without an entry never had one. */
  complete: boolean;
  /** In the order they were recorded. */
  entries: Map<string, string>;
}

/** The file with what a waiting start kept beside it. */
export interface StartersFile extends OneFile {
  waited: OneFile;
  /** Which of the two can't be read. */
  unreadable: readonly string[];
}

/** Security invariant: a file kept by a waiting start that can't be read counts as entries lost, as the file itself does. */
export function readStarters(file: string): StartersFile {
  const main = readOne(file), waited = readOne(file + WAITED);
  const unreadable = [...(main.state === "unreadable" ? [file] : []), ...(waited.state === "unreadable" ? [file + WAITED] : [])];
  for (const [threadId, person] of waited.entries) if (openTo(main.entries.get(threadId))) main.entries.set(threadId, person);
  return { ...main, ...(unreadable.length ? { state: "unreadable", complete: false } : {}), waited, unreadable };
}

/** Whether a real owner may still be recorded for a conversation with this entry. */
const openTo = (person: string | undefined): boolean => person === undefined || isClosedKey(person);

function readOne(file: string): OneFile {
  const entries = new Map<string, string>();
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable", complete: false, entries };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { state: "unreadable", complete: false, entries };
  const all = Object.entries(raw);
  for (const [threadId, person] of all) if (THREAD.test(threadId) && typeof person === "string" && KEY.test(person)) entries.set(threadId, person);
  const state = entries.size === all.length ? "ok" : "unreadable";
  return { state, complete: entries.delete(COMPLETE) && state === "ok", entries };
}

export function entriesLost(read: StartersFile, conversations: boolean): boolean {
  return !read.complete && (read.state === "unreadable" || (read.state === "missing" && conversations) || read.entries.size >= OLD_CAP);
}

export class ThreadStarters {
  readonly read: StartersFile;
  /** The unreadable file has no copy yet, so it must not be written over. */
  readonly uncopied: boolean;
  private readonly starters: Map<string, string>;
  private readonly file: string;
  private complete: boolean;
  private held: boolean;
  private unsaved: boolean;
  private waitedOnDisk: boolean;
  private retry: NodeJS.Timeout | undefined;

  /** `hold`: nothing is written until `settle`. */
  constructor(file: string, { hold = false }: { hold?: boolean } = {}) {
    this.file = file;
    this.read = readStarters(file);
    this.starters = new Map(this.read.entries);
    this.complete = this.read.complete;
    this.held = hold;
    this.unsaved = this.waitedOnDisk = this.read.waited.state !== "missing";
    this.uncopied = hold && this.read.unreadable.some((one) => keepUnreadableAside(one) === null);
  }

  get(threadId: string): string | undefined {
    return this.starters.get(threadId);
  }

  threadsOf(person: string, limit: number): string[] {
    const threads: string[] = [];
    for (const [threadId, starter] of [...this.starters].reverse()) {
      if (starter !== person) continue;
      threads.push(threadId);
      if (threads.length >= limit) break;
    }
    return threads;
  }

  people(): Set<string> {
    return new Set(this.starters.values());
  }

  reassign(move: (person: string) => boolean, to: string): string[] {
    if (!KEY.test(to)) return [];
    const moved: string[] = [];
    for (const [threadId, person] of this.starters) {
      if (person === to || !move(person)) continue;
      this.starters.set(threadId, to);
      moved.push(threadId);
    }
    if (moved.length) this.save();
    return moved;
  }

  /** A conversation whose person left the team, handed to the one it was shared with. */
  handTo(threadId: string, person: string): void {
    if (!KEY.test(person) || !THREAD.test(threadId)) throw new Error("not a person key and a conversation");
    this.save(new Map(this.starters).set(threadId, person));
    this.starters.set(threadId, person);
  }

  /** Record once; a thread keeps the person it was first opened for. */
  set(threadId: string, person: string | undefined): void {
    if (!person || !KEY.test(person) || !THREAD.test(threadId) || this.starters.has(threadId)) return;
    this.starters.set(threadId, person);
    if (this.held) this.read.waited.entries.set(threadId, person);
    this.saveOrRetry();
  }

  /** Gives conversations with no entry, or a closed one, the owner found for them, and records that none is missing now. */
  settle(owners: Iterable<readonly [threadId: string, person: string]>): boolean {
    this.fill(owners);
    if (!this.complete) this.unsaved = this.complete = true;
    this.held = false;
    return !this.unsaved || this.saveOrRetry();
  }

  /** Closes these for this run only: nothing is written, so the next start finds the file as it was. */
  closeUnsaved(threadIds: readonly string[]): void {
    this.fill(threadIds.map((threadId) => [threadId, closedKey(threadId)]));
  }

  /** Nothing is saved before the next start: what was closed for now may turn out to be someone's. */
  get waiting(): boolean {
    return this.held;
  }

  requireSettled(): void {
    if (this.held) throw new Error("who opened each conversation is not known before the next start");
  }

  private fill(owners: Iterable<readonly [string, string]>): void {
    for (const [threadId, person] of owners) {
      const now = this.starters.get(threadId);
      if (now === person || !openTo(now)) continue;
      this.starters.set(threadId, person);
      this.unsaved = true;
    }
  }

  private save(starters = this.starters): void {
    this.unsaved = true;
    this.requireSettled();
    writeFileAtomic(this.file, JSON.stringify({ ...(this.complete ? { [COMPLETE]: closedKey(COMPLETE) } : {}), ...Object.fromEntries(starters) }) + "\n", { mode: 0o600 });
    this.unsaved = false;
    clearTimeout(this.retry);
    this.retry = undefined;
    if (this.waitedOnDisk) try {
      rmSync(this.file + WAITED, { force: true });
      this.waitedOnDisk = false;
    } catch (error) {
      console.warn(`thread starters: could not remove ${this.file + WAITED}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** One that can't be read stays as it is: written over, the next start would no longer know that entries were lost. */
  private saveWaited(): void {
    const { state, entries } = this.read.waited;
    if (state === "unreadable") return;
    writeFileAtomic(this.file + WAITED, JSON.stringify(Object.fromEntries(entries)) + "\n", { mode: 0o600 });
    this.waitedOnDisk = true;
  }

  private saveOrRetry(): boolean {
    try {
      if (this.held) {
        this.unsaved = true;
        this.saveWaited();
        return false;
      }
      this.save();
      return true;
    } catch (error) {
      console.warn(`thread starters: could not save ${this.held ? this.file + WAITED : this.file}: ${error instanceof Error ? error.message : String(error)}`);
      clearTimeout(this.retry);
      this.retry = setTimeout(() => this.saveOrRetry(), RETRY_MS);
      this.retry.unref();
      return false;
    }
  }
}
