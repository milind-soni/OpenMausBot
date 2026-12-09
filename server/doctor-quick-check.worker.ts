// The doctor's look at messages.db once the server listens (doctor/quick-check-thread.ts), on a thread of its own.
import { parentPort, workerData } from "node:worker_threads";

import { quickCheck } from "./doctor/checks/messages-db.ts";

const { file, busyTimeoutMs } = workerData as { file: string; busyTimeoutMs: number };
parentPort!.postMessage(quickCheck(file, busyTimeoutMs));
