import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import type { MemoryInputs, MemorySnapshot } from "./lending-memory.ts";

/** A snapshot of a bot's memory read in a worker thread of its own, so thousands of conversation folders never hold the
 * event loop. The worker keeps its own caches, judged as the calling thread's are. It reads one snapshot at a time; one
 * that fails, or runs past `timeoutMs` once started, rejects, and the caller reads it itself. */
export function createMemoryScanWorker(timeoutMs = 120_000) {
  let worker: Worker | undefined;
  type Request = { inputs: MemoryInputs; described: boolean; resolve: (snapshot: MemorySnapshot) => void; reject: (error: Error) => void };
  const queue: Request[] = [];
  let current: { request: Request; timer: ReturnType<typeof setTimeout> } | undefined;
  const settle = (answer: (request: Request) => void) => {
    if (!current) return;
    const { request, timer } = current;
    current = undefined;
    clearTimeout(timer);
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
      settle((request) => reply.snapshot ? request.resolve(reply.snapshot) : request.reject(new Error("the memory scan failed")));
    });
    started.on("error", () => stop(started));
    started.on("exit", () => stop(started));
    return started;
  };
  const next = () => {
    if (current) return;
    const request = queue.shift();
    if (!request) { worker?.unref(); return; }
    let running: Worker;
    try { running = worker ??= start(); } catch (error) { request.reject(error as Error); next(); return; }
    running.ref();
    current = { request, timer: setTimeout(() => stop(running), timeoutMs) };
    try { running.postMessage({ inputs: request.inputs, described: request.described }); } catch { stop(running); }
  };
  return {
    scan(inputs: MemoryInputs, opts: { described?: boolean } = {}): Promise<MemorySnapshot> {
      return new Promise((resolve, reject) => { queue.push({ inputs, described: opts.described === true, resolve, reject }); next(); });
    },
    close() {
      for (const request of queue.splice(0)) request.reject(new Error("the memory scan stopped"));
      if (worker) stop(worker);
    },
  };
}
