import { parentPort } from "node:worker_threads";
import { memoryFilesOf, snapshotOf, type MemoryInputs } from "./lending-memory.ts";

parentPort!.on("message", ({ inputs, described }: { inputs: MemoryInputs; described: boolean }) => {
  try {
    parentPort!.postMessage({ snapshot: snapshotOf(memoryFilesOf(inputs), described) });
  } catch {
    parentPort!.postMessage({ failed: true });
  }
});
