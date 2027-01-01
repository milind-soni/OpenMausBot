import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readCapture } from "./capture.ts";
import { exitCode, type Verdict } from "./contracts.ts";
import { isObservation, record, type Observation } from "./events.ts";
import { inspect } from "./monitor.ts";

export function checkTrace(input: string | readonly unknown[]): Verdict {
  let rows: readonly unknown[];
  if (typeof input === "string") {
    const parsed: unknown[] = [];
    if (!input.trim()) return { kind: "invalid", index: 0 };
    for (const line of input.trimEnd().split(/\r?\n/)) {
      try { parsed.push(JSON.parse(line)); }
      catch { return { kind: "invalid", index: parsed.length + 1 }; }
    }
    rows = parsed;
  } else {
    rows = input;
  }
  if (!rows.length) return { kind: "invalid", index: 0 };
  if (record(rows[0]) && "dir" in rows[0]) return readCapture(rows).verdict;
  const events: Observation[] = [];
  for (const row of rows) {
    if (!isObservation(row)) return { kind: "invalid", index: events.length + 1 };
    events.push(row);
  }
  return inspect(events);
}

function isEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync.native(fileURLToPath(import.meta.url)) === realpathSync.native(entry);
  } catch {
    return false;
  }
}

if (isEntry()) {
  const result = checkTrace(readFileSync(process.argv[2] ?? 0, "utf8"));
  console.log(JSON.stringify(result));
  process.exitCode = exitCode[result.kind];
}
