import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";

import type { WorkerReply, WorkerRequest, WorkerSyncItemResult } from "../agent-session-parse.worker.ts";
import { createDefaultAgentSessionRegistry } from "./providers/built-in.ts";
import type { AgentSessionProvider, DiscoveredSession } from "./provider.ts";
import type { AgentSessionAgent, AgentSessionSummaryDraft } from "./types.ts";

const WORKER_IDLE_MS = 10_000;
const WORKER_MIN_BATCH = 24;
const LARGE_ENTRY_BYTES = 2 * 1024 * 1024;
const MAX_WORKERS = Math.min(Math.max(2, availableParallelism() - 2), 8);

let builtinSingletons: ReadonlySet<AgentSessionProvider<any>> | null = null;
function isBuiltInProvider(provider: AgentSessionProvider<any>): boolean {
  builtinSingletons ??= new Set(createDefaultAgentSessionRegistry().all());
  return builtinSingletons.has(provider);
}

export function canUseWorkerPool(provider: AgentSessionProvider<any>, itemCount: number): boolean {
  return itemCount >= WORKER_MIN_BATCH && isBuiltInProvider(provider);
}

export function canUseWorkerPoolForSummaries(provider: AgentSessionProvider<any>, itemCount: number): boolean {
  if (!canUseWorkerPool(provider, itemCount)) return false;
  return agentSessionWorkerPool.isWarm() || provider.preferWorkerSummaries === true;
}

interface WorkerSlot {
  worker: Worker;
  inFlight: number;
  pending: Map<number, { resolve: (reply: WorkerReply) => void; reject: (error: Error) => void }>;
}

class AgentSessionWorkerPool {
  private slots: WorkerSlot[] = [];
  private sequence = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private failedToSpawn = false;

  isWarm(): boolean {
    return this.slots.length > 0;
  }

  private workerUrl(): URL {
    const tsUrl = new URL("../agent-session-parse.worker.ts", import.meta.url);
    return existsSync(tsUrl) ? tsUrl : new URL("../agent-session-parse.worker.js", import.meta.url);
  }

  private ensureSlots(desired: number): WorkerSlot[] {
    if (this.failedToSpawn) return [];
    const target = Math.min(MAX_WORKERS, Math.max(1, desired));
    while (this.slots.length < target) {
      let worker: Worker;
      try {
        worker = new Worker(this.workerUrl(), { execArgv: [] });
      } catch {
        this.failedToSpawn = true;
        return this.slots;
      }
      const slot: WorkerSlot = { worker, inFlight: 0, pending: new Map() };
      worker.on("message", (reply: WorkerReply) => {
        const req = slot.pending.get(reply.id);
        if (!req) return;
        slot.pending.delete(reply.id);
        slot.inFlight = Math.max(0, slot.inFlight - 1);
        if (slot.inFlight === 0) worker.unref();
        this.scheduleIdleShutdown();
        if ("failed" in reply) req.reject(new Error("Agent session worker task failed."));
        else req.resolve(reply);
      });
      const dropSlot = () => {
        const index = this.slots.indexOf(slot);
        if (index >= 0) this.slots.splice(index, 1);
        for (const req of slot.pending.values()) req.reject(new Error("Agent session worker exited."));
        slot.pending.clear();
        slot.inFlight = 0;
      };
      worker.on("error", dropSlot);
      worker.on("exit", dropSlot);
      worker.unref();
      this.slots.push(slot);
    }
    return this.slots;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private scheduleIdleShutdown(): void {
    if (this.slots.some((slot) => slot.inFlight > 0)) return;
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      if (this.slots.every((slot) => slot.inFlight === 0)) void this.shutdown();
    }, WORKER_IDLE_MS);
    this.idleTimer.unref();
  }

  private pickSlot(desiredWorkers: number): WorkerSlot | null {
    const slots = this.ensureSlots(desiredWorkers);
    if (!slots.length) return null;
    let best = slots[0]!;
    for (let i = 1; i < slots.length; i += 1) {
      if (slots[i]!.inFlight < best.inFlight) best = slots[i]!;
    }
    return best;
  }

  private dispatch(request: Omit<WorkerRequest, "id">, desiredWorkers: number): Promise<WorkerReply> {
    this.clearIdleTimer();
    const slot = this.pickSlot(desiredWorkers);
    if (!slot) return Promise.reject(new Error("Worker pool unavailable."));
    const id = ++this.sequence;
    slot.inFlight += 1;
    slot.worker.ref();
    return new Promise((resolve, reject) => {
      slot.pending.set(id, { resolve, reject });
      try {
        slot.worker.postMessage({ ...request, id });
      } catch (error) {
        slot.pending.delete(id);
        slot.inFlight = Math.max(0, slot.inFlight - 1);
        if (slot.inFlight === 0) slot.worker.unref();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async mapSyncBatches(
    agent: AgentSessionAgent,
    home: string,
    entries: readonly DiscoveredSession[],
    onBatch: (batchEntries: readonly DiscoveredSession[], results: readonly WorkerSyncItemResult[]) => boolean,
  ): Promise<boolean> {
    if (!entries.length) return true;
    const chunks: DiscoveredSession[][] = [];
    // Keep the first chunk small so cold search observes initial indexed results promptly.
    const firstSize = Math.min(10, entries.length);
    chunks.push(entries.slice(0, firstSize));
    // Schedule remaining entries largest-first (LPT) so multi-MB archives never trail as stragglers.
    const rest = entries.slice(firstSize).sort((a, b) => b.size - a.size);
    let current: DiscoveredSession[] = [];
    for (const entry of rest) {
      if (entry.size >= LARGE_ENTRY_BYTES) {
        if (current.length) { chunks.push(current); current = []; }
        chunks.push([entry]);
      } else {
        current.push(entry);
        if (current.length >= 8) { chunks.push(current); current = []; }
      }
    }
    if (current.length) chunks.push(current);

    const desiredWorkers = Math.min(MAX_WORKERS, chunks.length);
    let nextChunk = 0;
    let stopped = false;

    const runWorkerLoop = async (): Promise<void> => {
      while (!stopped) {
        const index = nextChunk;
        nextChunk += 1;
        if (index >= chunks.length) break;
        const batch = chunks[index]!;
        const reply = await this.dispatch({ kind: "sync-batch", agent, home, entries: batch }, desiredWorkers);
        if ("failed" in reply || reply.kind !== "sync-batch") throw new Error("Unexpected worker reply.");
        if (!onBatch(batch, reply.results)) {
          stopped = true;
          break;
        }
      }
    };

    try {
      await Promise.all(Array.from({ length: desiredWorkers }, runWorkerLoop));
      return true;
    } catch {
      return false;
    }
  }

  async readSummaries(
    agent: AgentSessionAgent,
    home: string,
    entries: readonly DiscoveredSession[],
  ): Promise<Array<AgentSessionSummaryDraft | null> | null> {
    if (!entries.length) return [];
    const desiredWorkers = Math.min(MAX_WORKERS, Math.max(2, Math.ceil(entries.length / 16)));
    const chunkSize = Math.max(8, Math.ceil(entries.length / (desiredWorkers * 3)));
    const chunks: Array<{ offset: number; items: DiscoveredSession[] }> = [];
    for (let i = 0; i < entries.length; i += chunkSize) {
      chunks.push({ offset: i, items: entries.slice(i, i + chunkSize) });
    }
    const output: Array<AgentSessionSummaryDraft | null> = Array.from({ length: entries.length }, () => null);
    let nextChunk = 0;

    const runWorkerLoop = async (): Promise<void> => {
      for (;;) {
        const index = nextChunk;
        nextChunk += 1;
        if (index >= chunks.length) break;
        const { offset, items } = chunks[index]!;
        const reply = await this.dispatch({ kind: "summary-batch", agent, home, entries: items }, desiredWorkers);
        if ("failed" in reply || reply.kind !== "summary-batch") throw new Error("Unexpected worker reply.");
        for (let j = 0; j < reply.summaries.length; j += 1) {
          output[offset + j] = reply.summaries[j] ?? null;
        }
      }
    };

    try {
      await Promise.all(Array.from({ length: desiredWorkers }, runWorkerLoop));
      return output;
    } catch {
      return null;
    }
  }

  async shutdown(): Promise<void> {
    this.clearIdleTimer();
    const toStop = this.slots.splice(0);
    await Promise.all(toStop.map((slot) => slot.worker.terminate().catch(() => {})));
  }
}

export const agentSessionWorkerPool = new AgentSessionWorkerPool();
