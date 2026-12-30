// What a move last put at each path of a bot's folders here, by hash: <data folder>/move-files/<bot>.ndjson, a line for
// each file as it is stored, the last one for a path counts. A listing says it (`came`, cloud-send-files.ts), so when the
// bot goes back, a file the other place still holds as it was then is known to be untouched there, whatever its date says.
// A file with no line is one nobody can say that of.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "./atomic.ts";

const FOLDER = "move-files";
const SHA = /^[a-f0-9]{64}$/u;
/** Written again without the lines that no longer count once there are this many more of them than files. */
const SPARE_LINES = 1_000;
const fileOf = (dataDir: string, botId: string) => join(dataDir, cameFile(botId));
const line = (path: string, sha256: string) => `${JSON.stringify([path, sha256])}\n`;

/** Said only once the file is stored: a line for one that never was would take an older file for this one. */
export function recordCame(dataDir: string, botId: string, path: string, sha256: string): void {
  // Without its line the file counts as unknown, and both are kept: never a reason to refuse it.
  try {
    mkdirSync(join(dataDir, FOLDER), { recursive: true, mode: 0o700 });
    appendFileSync(fileOf(dataDir, botId), line(path, sha256), { mode: 0o600 });
  } catch {}
}

/** Goes with the bot when it is deleted here (host/delete-leftovers.ts). */
export const cameFile = (botId: string) => join(FOLDER, `${botId}.ndjson`);

/** `present`: the bot's files here now; written again, the record keeps only theirs. */
export function cameTo(dataDir: string, botId: string, present?: ReadonlySet<string>): Map<string, string> {
  const came = new Map<string, string>();
  let lines: string[];
  try { lines = readFileSync(fileOf(dataDir, botId), "utf8").split("\n"); } catch { return came; }
  for (const entry of lines) {
    // A line a crash cut short is left out.
    try {
      const [path, sha256] = JSON.parse(entry) as [unknown, unknown];
      if (typeof path === "string" && typeof sha256 === "string" && SHA.test(sha256)) came.set(path, sha256);
    } catch {}
  }
  const counts = present ? [...came].filter(([path]) => present.has(path)) : [...came];
  if (lines.length > 2 * counts.length + SPARE_LINES) {
    try { writeFileAtomic(fileOf(dataDir, botId), counts.map(([path, sha256]) => line(path, sha256)).join("")); } catch {}
  }
  return came;
}
