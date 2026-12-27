import { parentPort } from "node:worker_threads";
import { walkAll } from "./cloud-sync-store.ts";
import type { WalkAsk } from "./cloud-sync-walk-thread.ts";

const port = parentPort!;
port.on("message", (ask: WalkAsk) => {
  port.postMessage(walkAll(ask, (found) => port.postMessage({ found, more: true })));
});
