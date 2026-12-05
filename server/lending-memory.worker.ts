import { parentPort } from "node:worker_threads";
import { boxMemory } from "./box-memory.ts";
import { holdWarmCaches, memoryFilesOf, mergedOver, snapshotOf, type MemoryInputs } from "./lending-memory.ts";

holdWarmCaches(boxMemory().bytes);
/** What the last trusted writes read before writing, until each sends what it wrote or lets it go (about 15 MB each at
 * 11,000 conversations): two at most. */
const kept = new Map<number, Record<string, string>>();
type Request = { inputs: MemoryInputs; keep?: number } | { merge: number; memory: Record<string, string> } | { drop: number };
parentPort!.on("message", (request: Request) => {
  if ("drop" in request) { kept.delete(request.drop); return; }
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
      for (const old of kept.keys()) if (kept.size > 2) kept.delete(old);
    }
    parentPort!.postMessage({ snapshot: snapshotOf(files) });
  } catch {
    parentPort!.postMessage({ failed: true });
  }
});
