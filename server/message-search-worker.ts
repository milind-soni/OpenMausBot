import type { RecallLookup, LookupRows } from "./message-db-recall.ts";
import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import type { SearchHit } from "./message-search-query.ts";

type Reply = { id: number; hits?: SearchHit[]; recall?: LookupRows; failed?: boolean };

export class SearchUnavailable extends Error {
  readonly status = 503;
}

export const SEARCH_WORKER_IDLE_MS = 60_000;

export class MessageSearchWorker {
  private worker: Worker | undefined;
  private stopping: Promise<void> = Promise.resolve();
  private sequence = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly pending = new Map<number, {
    resolve: (reply: Reply) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  private readonly file: string;
  private readonly timeoutMs: number;
  private readonly idleMs: number;
  constructor(file: string, timeoutMs = 30_000, idleMs = SEARCH_WORKER_IDLE_MS) {
    this.file = file;
    this.timeoutMs = timeoutMs;
    this.idleMs = idleMs;
  }

  search(query: string, limit: number, threadId?: string): Promise<SearchHit[]> {
    return this.request({ query, limit, threadId }).then(reply => reply.hits ?? []);
  }

  async recall(recall: RecallLookup): Promise<LookupRows> {
    const reply = await this.request({ recall });
    if (!reply.recall) throw new SearchUnavailable("Recall could not finish.");
    return reply.recall;
  }

  private request(input: { query: string; limit: number; threadId?: string } | { recall: RecallLookup }): Promise<Reply> {
    if (this.pending.size >= 8) return Promise.reject(new SearchUnavailable("Search is busy. Try again shortly."));
    this.clearIdleTimer();
    if (!this.worker) {
      const source = new URL("./message-search.worker.ts", import.meta.url);
      const worker = new Worker(existsSync(source) ? source : new URL("./message-search.worker.js", import.meta.url), {
        workerData: { file: this.file },
        // Do not inherit test loaders or inspector ports into the worker.
        execArgv: [],
      });
      this.worker = worker;
      worker.on("message", (reply: Reply) => {
        if (this.worker !== worker) return;
        const request = this.pending.get(reply.id);
        if (!request) return;
        clearTimeout(request.timer);
        this.pending.delete(reply.id);
        if (reply.failed) request.reject(new SearchUnavailable("Search could not finish. Try again shortly."));
        else request.resolve(reply);
        if (!this.pending.size) {
          worker.unref();
          this.idleTimer = setTimeout(() => {
            if (this.worker === worker && !this.pending.size) void this.close();
          }, this.idleMs);
          this.idleTimer.unref();
        }
      });
      worker.on("error", () => {
        if (this.worker === worker) void this.close();
      });
      worker.on("exit", () => {
        if (this.worker === worker) void this.close();
      });
    }
    const worker = this.worker;
    worker.ref();
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { void this.close(); }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { worker.postMessage({ id, ...input }); }
      catch { void this.close(); }
    });
  }

  private clearIdleTimer(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  async close(): Promise<void> {
    this.clearIdleTimer();
    const worker = this.worker;
    this.worker = undefined;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(new SearchUnavailable("Search was interrupted. Try again shortly."));
    }
    this.pending.clear();
    if (worker) this.stopping = Promise.all([this.stopping, worker.terminate()]).then(() => {});
    await this.stopping;
  }
}
