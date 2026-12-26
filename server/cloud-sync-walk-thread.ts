// Reading every conversation's folder, or one folder of tens of thousands of files, takes many seconds from a slow disk.
import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";

/** Every bot folder under `root`, every file sync carries in it, or none: the directories left empty in it go ("prune"). */
export interface WalkAsk { kind: "folders" | "files" | "prune"; root: string }
/** What a walk met, in its order; `failed` is the error that ended it early. */
export interface Walked<T = unknown> { found: T[]; failed?: { message: string; code?: string } }
export const walkError = ({ message, code }: NonNullable<Walked["failed"]>): Error => Object.assign(new Error(message), { code });

interface Asked { ask: WalkAsk; answer: Promise<Walked>; resolve: (walked: Walked) => void; reject: (error: Error) => void }

export const WALK_THREAD_IDLE_MS = 60_000;

/**
 * Walks folders in a thread of their own, one at a time: a folder is never walked twice at once, and one directory is open
 * at most. A walk that has not begun yet answers everyone who asks for it. `here` is the same walk on the calling thread,
 * for when the thread can't start or ends without an answer.
 */
export function createWalkThread(here: (ask: WalkAsk) => Walked, idleMs = WALK_THREAD_IDLE_MS) {
  const queue: Asked[] = [];
  let worker: Worker | undefined, current: Asked | undefined, idle: ReturnType<typeof setTimeout> | undefined, closed = false;

  const closedError = () => new Error("Files stopped while a folder was being read.");
  const stop = () => {
    const stopping = worker;
    worker = undefined;
    void stopping?.terminate();
  };
  const settle = (answer: (asked: Asked) => void) => {
    const asked = current;
    current = undefined;
    if (asked) answer(asked);
    next();
  };
  const readHere = (why: string) => (asked: Asked) => {
    console.warn(`[files] reading a folder on the server's own thread: ${why}`);
    try { asked.resolve(here(asked.ask)); } catch (error) { asked.reject(error as Error); }
  };
  const start = () => {
    const source = new URL("./cloud-sync-walk.worker.ts", import.meta.url);
    // Not the parent's flags: no test loader or inspector port.
    const started = new Worker(existsSync(source) ? source : new URL("./cloud-sync-walk.worker.js", import.meta.url), { execArgv: [] });
    const found: unknown[] = [];
    started.on("message", (part: Walked & { more?: true }) => {
      if (worker !== started) return;
      for (const entry of part.found) found.push(entry);
      if (part.more) return;
      const walked = { ...part, found: found.splice(0) };
      settle((asked) => asked.resolve(walked));
    });
    const ended = (why: string) => {
      if (worker !== started) return;
      worker = undefined;
      settle(readHere(why));
    };
    started.on("error", (error) => ended((error as Error).message));
    started.on("exit", (code) => ended(`the other one ended with code ${code}`));
    return started;
  };
  const next = () => {
    if (current || closed) return;
    clearTimeout(idle);
    current = queue.shift();
    if (!current) {
      worker?.unref();
      idle = setTimeout(stop, idleMs);
      idle.unref();
      return;
    }
    try {
      worker ??= start();
      worker.ref();
      worker.postMessage(current.ask);
    } catch (error) { settle(readHere((error as Error).message)); }
  };

  return {
    walk<T>(ask: WalkAsk): Promise<Walked<T>> {
      if (closed) return Promise.reject(closedError());
      const same = queue.find((asked) => asked.ask.kind === ask.kind && asked.ask.root === ask.root);
      if (same) return same.answer as Promise<Walked<T>>;
      let resolve!: Asked["resolve"], reject!: Asked["reject"];
      const answer = new Promise<Walked>((yes, no) => { resolve = yes; reject = no; });
      queue.push({ ask, answer, resolve, reject });
      next();
      return answer as Promise<Walked<T>>;
    },
    close(): void {
      closed = true;
      clearTimeout(idle);
      stop();
      const unanswered = [...(current ? [current] : []), ...queue.splice(0)];
      current = undefined;
      for (const asked of unanswered) asked.reject(closedError());
    },
  };
}
