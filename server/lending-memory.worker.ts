import { totalmem } from "node:os";
import { parentPort } from "node:worker_threads";
import { holdWarmCaches, memoryFilesOf, snapshotOf, type MemoryInputs } from "./lending-memory.ts";

holdWarmCaches(totalmem());
parentPort!.on("message", ({ inputs, described }: { inputs: MemoryInputs; described: boolean }) => {
  try {
    parentPort!.postMessage({ snapshot: snapshotOf(memoryFilesOf(inputs), described) });
  } catch {
    parentPort!.postMessage({ failed: true });
  }
});
