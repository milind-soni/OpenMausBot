// Test support: resumes a saved script run in a process of its own. argv: snapshot file, answers JSON, args JSON, call
// log file, journal file (read, then written back). Prints the outcome as JSON, a saved run's bytes as base64.
import { readFileSync, writeFileSync } from "node:fs";

import { fakeExecutors } from "./fake-executors.ts";
import { resumeScript, type JournalEntry } from "./run.ts";

const [snapshotFile, answers, args, log, journalFile] = process.argv.slice(2);
const { exec } = fakeExecutors({ log: log! });
const journal = new Map(Object.entries(JSON.parse(readFileSync(journalFile!, "utf8")) as Record<string, JournalEntry>));
const outcome = await resumeScript(readFileSync(snapshotFile!), JSON.parse(answers!), JSON.parse(args!), { exec, journal });
writeFileSync(journalFile!, JSON.stringify(Object.fromEntries(journal)));
process.stdout.write(JSON.stringify(outcome.status === "waiting" ? { ...outcome, snapshot: Buffer.from(outcome.snapshot).toString("base64"), pid: process.pid } : { ...outcome, pid: process.pid }));
