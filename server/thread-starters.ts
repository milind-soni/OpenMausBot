// Who each thread is for (server-private, 0600, never on the wire): decides whose session may answer its cards on a shared workspace.
import { readFileSync } from "node:fs";

import { writeFileAtomic } from "./atomic.ts";

const KEY = /^p_[\w-]{22}$/;
const THREAD = /^[\w-]{1,128}$/;
const MAX_ENTRIES = 50_000;

/** A person `set` records; a marker such as nobody is not one, and a fork for nobody needs no owner on disk. */
export const isThreadStarter = (person: string | null | undefined): person is string => typeof person === "string" && KEY.test(person);

export class ThreadStarters {
  private readonly starters = new Map<string, string>();
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    for (const [threadId, person] of Object.entries(raw)) {
      if (THREAD.test(threadId) && typeof person === "string" && KEY.test(person)) this.starters.set(threadId, person);
    }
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
    if (moved.length) writeFileAtomic(this.file, JSON.stringify(Object.fromEntries(this.starters)) + "\n", { mode: 0o600 });
    return moved;
  }

  /** A conversation whose person left the team, handed to the one it was shared with. */
  handTo(threadId: string, person: string): void {
    if (!KEY.test(person) || !this.starters.has(threadId)) return;
    this.starters.set(threadId, person);
    writeFileAtomic(this.file, JSON.stringify(Object.fromEntries(this.starters)) + "\n", { mode: 0o600 });
  }

  /** Record once; a thread keeps the person it was first opened for. False when a person it was given is not on disk and
   * was not recorded before, so a caller who must not lose the owner can refuse. */
  set(threadId: string, person: string | undefined): boolean {
    if (!person) return true;
    if (!KEY.test(person) || !THREAD.test(threadId)) return false;
    if (this.starters.has(threadId)) return true;
    const staged = new Map(this.starters);
    staged.set(threadId, person);
    while (staged.size > MAX_ENTRIES) staged.delete(staged.keys().next().value!);
    try {
      writeFileAtomic(this.file, JSON.stringify(Object.fromEntries(staged)) + "\n", { mode: 0o600 });
    } catch (error) {
      console.warn(`thread starters: could not save ${this.file}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    this.starters.clear();
    for (const [thread, owner] of staged) this.starters.set(thread, owner);
    return true;
  }
}
