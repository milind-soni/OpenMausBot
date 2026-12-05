// EXPERIMENT (test support): resumes a saved run in a process of its own. argv: snapshot file, answers JSON, args JSON,
// call log file. Prints the outcome as JSON, a saved run's bytes as base64.
import { readFileSync } from "node:fs";

import { fakeExecutors } from "./fake-executors.ts";
import { resumeScript } from "./run.ts";

const [snapshotFile, answers, args, log] = process.argv.slice(2);
const { exec } = fakeExecutors({ log: log! });
const sealKey = Buffer.from(process.env.OMB_TEST_SEAL_KEY ?? "", "hex");
const outcome = await resumeScript(readFileSync(snapshotFile!), JSON.parse(answers!), JSON.parse(args!), { exec, sealKey });
process.stdout.write(JSON.stringify(outcome.status === "waiting" ? { ...outcome, snapshot: Buffer.from(outcome.snapshot).toString("base64"), pid: process.pid } : { ...outcome, pid: process.pid }));
