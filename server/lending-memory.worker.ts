import { totalmem } from "node:os";
import { parentPort } from "node:worker_threads";
import { holdWarmCaches, memoryFilesOf, mergedOver, snapshotOf, type MemoryInputs } from "./lending-memory.ts";

holdWarmCaches(totalmem());
/** Snapshots kept for the trusted write that asked for one, until it sends what it wrote; only the last few. */
const kept = new Map<number, Record<string, string>>();
parentPort!.on("message", (request: { inputs: MemoryInputs; keep?: number } | { merge: number; memory: Record<string, string> }) => {
  try {
    if ("merge" in request) {
      const before = kept.get(request.merge);
      kept.delete(request.merge);
      parentPort!.postMessage(before ? { snapshot: snapshotOf(mergedOver(before, request.memory)) } : { failed: true });
      return;
    }
    const files = memoryFilesOf(request.inputs);
    if (request.keep !== undefined) {
      kept.set(request.keep, files);
      for (const old of kept.keys()) if (kept.size > 8) kept.delete(old);
    }
    parentPort!.postMessage({ snapshot: snapshotOf(files) });
  } catch {
    parentPort!.postMessage({ failed: true });
  }
});
