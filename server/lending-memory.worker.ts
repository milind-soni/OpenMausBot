import { parentPort } from "node:worker_threads";
import { memoryFilesOf, snapshotOf, type MemoryInputs } from "./lending-memory.ts";

parentPort!.on("message", (inputs: MemoryInputs) => {
  try {
    parentPort!.postMessage({ snapshot: snapshotOf(memoryFilesOf(inputs)) });
  } catch {
    parentPort!.postMessage({ failed: true });
  }
});
