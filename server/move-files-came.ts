// What a move last put at each path of a bot's folders here (`came`), and each file as the bot last left here with it
// (`left`), by hash: <data folder>/move-files/<bot>.ndjson, a line for each, the last one for a path counts. A listing says
// it (cloud-send-files.ts), so when the bot goes back, a file the other place still holds as it was then is known to be
// untouched there, whatever its date says. A file with no line is one nobody can say that of.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "./atomic.ts";

const FOLDER = "move-files";
const SHA = /^[a-f0-9]{64}$/u;
/** Written again without the lines that no longer count once there are this many more of them than files. */
const SPARE_LINES = 1_000;
const fileOf = (dataDir: string, botId: string) => join(dataDir, cameFile(botId));
const line = (path: string, sha256: string, left = false) => `${JSON.stringify(left ? [path, sha256, "left"] : [path, sha256])}\n`;
const whole = ({ came, left }: Moved) => [...came].map(([path, sha256]) => line(path, sha256)).join("") + [...left].map(([path, sha256]) => line(path, sha256, true)).join("");

/** `came`: what a move last put at each path here. `left`: what was there as the bot last left, but where a move put a file
 * since. */
export interface Moved { came: Map<string, string>; left: Map<string, string> }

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

/** The bot is held to leave with these files (`all`: every one it has here): the last listing before it went is what it
 * left with. */
export function recordLeft(dataDir: string, botId: string, files: ReadonlyArray<{ path: string; sha256: string }>, all: boolean): void {
  const { came, left } = movedOf(dataDir, botId);
  const next = new Map([...(all ? [] : left), ...files.map(({ path, sha256 }) => [path, sha256] as const)]);
  if (next.size === left.size && [...next].every(([path, sha256]) => left.get(path) === sha256)) return;
  // Without it they count as unknown, as above.
  try {
    mkdirSync(join(dataDir, FOLDER), { recursive: true, mode: 0o700 });
    writeFileAtomic(fileOf(dataDir, botId), whole({ came, left: next }), { mode: 0o600 });
  } catch {}
}

/** `present`: the bot's files here now; written again, the record keeps only theirs. */
export function movedOf(dataDir: string, botId: string, present?: ReadonlySet<string>): Moved {
  const came = new Map<string, string>(), left = new Map<string, string>();
  let lines: string[];
  try { lines = readFileSync(fileOf(dataDir, botId), "utf8").split("\n"); } catch { return { came, left }; }
  for (const entry of lines) {
    // A line a crash cut short is left out.
    try {
      const [path, sha256, kind] = JSON.parse(entry) as [unknown, unknown, unknown];
      if (typeof path !== "string" || typeof sha256 !== "string" || !SHA.test(sha256)) continue;
      if (kind === "left") left.set(path, sha256);
      else { came.set(path, sha256); left.delete(path); }
    } catch {}
  }
  if (present) for (const kept of [came, left]) for (const path of kept.keys()) if (!present.has(path)) kept.delete(path);
  if (lines.length > 2 * (came.size + left.size) + SPARE_LINES) {
    try { writeFileAtomic(fileOf(dataDir, botId), whole({ came, left }), { mode: 0o600 }); } catch {}
  }
  return { came, left };
}
