import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";

import { quickCheck, type Verdict } from "./checks/messages-db.ts";

function workerUrl(): URL | null {
  // From the source (server/doctor/), the bundle (dist-server/, beside its chunks), or a compiled copy.
  for (const candidate of ["../doctor-quick-check.worker.ts", "./doctor-quick-check.worker.js", "../doctor-quick-check.worker.js"]) {
    const url = new URL(candidate, import.meta.url);
    if (existsSync(url)) return url;
  }
  return null;
}

/** SQLite's check of messages.db on its own thread, so the server answers meanwhile; on this thread where none can start. */
export function quickCheckOffThread(file: string, busyTimeoutMs: number, url: URL | null = workerUrl(), log: (line: string) => void = (line) => console.warn(line)): Promise<Verdict> {
  const onThisThread = (why: string) => {
    log(`[doctor] checking messages.db on the server's own thread: ${why}`);
    return quickCheck(file, busyTimeoutMs);
  };
  if (!url) return Promise.resolve(onThisThread("its worker file is missing"));
  return new Promise((resolve) => {
    let worker: Worker;
    try {
      // No test loaders or inspector ports into the thread.
      worker = new Worker(url, { workerData: { file, busyTimeoutMs }, execArgv: [] });
    } catch (error) {
      resolve(onThisThread(`its thread did not start (${error instanceof Error ? error.message.slice(0, 120) : String(error)})`));
      return;
    }
    // A server stopping mid-check does not wait for it: the version is then not recorded, and the next start checks again.
    worker.unref();
    let answered = false;
    worker.once("message", (verdict: Verdict) => { answered = true; resolve(verdict); });
    worker.once("error", (error: Error) => { if (!answered) { answered = true; resolve({ kind: "unchecked", reason: `the check's thread failed: ${error.message.slice(0, 120)}` }); } });
    worker.once("exit", () => { if (!answered) { answered = true; resolve({ kind: "unchecked", reason: "the check's thread stopped" }); } });
  });
}
