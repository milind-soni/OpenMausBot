import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import type { MemoryInputs, MemorySnapshot } from "./lending-memory.ts";

/** A read past this is stuck (a hung network mount), not slow: the worker is replaced and the caller reads it itself. */
export const STUCK_READ_MS = 10 * 60_000;

/** A snapshot of a bot's memory read in a worker thread of its own, so thousands of conversation folders never hold the
 * event loop. The worker keeps its own caches, judged as the calling thread's are, and reads one snapshot at a time,
 * however long that takes: a slow read is waited for, never cut short to be read again on the calling thread. Only a
 * worker that fails, exits or is stuck rejects its read, and the caller reads it itself. A read nobody wants any more is
 * skipped. */
export function createMemoryScanWorker({ stuckMs = STUCK_READ_MS, log = () => {} }: { stuckMs?: number; log?: (line: string) => void } = {}) {
  let worker: Worker | undefined;
  type Request = { message: unknown; kept?: number; wanted: () => boolean; resolve: (snapshot: MemorySnapshot) => void; reject: (error: Error) => void };
  let sequence = 0;
  const queue: Request[] = [];
  let current: Request | undefined, stuck: ReturnType<typeof setTimeout> | undefined;
  const settle = (answer: (request: Request) => void) => {
    const request = current;
    if (!request) return;
    current = undefined;
    clearTimeout(stuck);
    answer(request);
    next();
  };
  const stop = (stopping: Worker) => {
    if (worker !== stopping) return;
    worker = undefined;
    void stopping.terminate();
    settle((request) => request.reject(new Error("the memory scan stopped")));
  };
  const start = () => {
    const source = new URL("./lending-memory.worker.ts", import.meta.url);
    // Not the parent's flags: no test loader or inspector port.
    const started = new Worker(existsSync(source) ? source : new URL("./lending-memory.worker.js", import.meta.url), { execArgv: [] });
    started.on("message", (reply: { snapshot?: MemorySnapshot }) => {
      if (worker !== started) return;
      settle((request) => reply.snapshot ? request.resolve(request.kept === undefined ? reply.snapshot : { ...reply.snapshot, kept: request.kept }) : request.reject(new Error("the memory scan failed")));
    });
    started.on("error", () => stop(started));
    started.on("exit", () => stop(started));
    return started;
  };
  const next = () => {
    if (current) return;
    let request = queue.shift();
    while (request && !request.wanted()) { request.reject(new Error("no longer wanted")); request = queue.shift(); }
    if (!request) { worker?.unref(); return; }
    let running: Worker;
    try { running = worker ??= start(); } catch (error) { request.reject(error as Error); next(); return; }
    running.ref();
    current = request;
    stuck = setTimeout(() => {
      log(`lending: a memory snapshot has been reading for ${Math.round(stuckMs / 60_000)} minutes; starting its worker again and reading it on the server's thread`);
      stop(running);
    }, stuckMs);
    try { running.postMessage(request.message); } catch { stop(running); }
  };
  return {
    /** `keep`: the worker keeps what it read for merge(), which the snapshot's `kept` names. */
    scan(inputs: MemoryInputs, opts: { keep?: boolean; wanted?: () => boolean } = {}): Promise<MemorySnapshot> {
      const kept = opts.keep ? ++sequence : undefined;
      return new Promise((resolve, reject) => {
        queue.push({ message: { inputs, keep: kept }, kept, wanted: opts.wanted ?? (() => true), resolve, reject });
        next();
      });
    },
    /** The snapshot `kept` names, with MEMORY.md and memory/** as `memory` has them (mergedOver), read by nobody. */
    merge(kept: number, memory: Record<string, string>): Promise<MemorySnapshot> {
      return new Promise((resolve, reject) => { queue.push({ message: { merge: kept, memory }, wanted: () => true, resolve, reject }); next(); });
    },
    /** A kept snapshot no merge will ask for. */
    drop(kept: number) { try { worker?.postMessage({ drop: kept }); } catch {} },
    close() {
      for (const request of queue.splice(0)) request.reject(new Error("the memory scan stopped"));
      if (worker) stop(worker);
    },
  };
}
