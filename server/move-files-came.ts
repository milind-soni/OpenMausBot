// What a move last put at each path of a bot's folders here (`came`), and each file as the bot last left here with it
// (`left`), by hash: <data folder>/move-files/<bot>.ndjson, a line for each, the last one for a path counts. A listing says
// it (cloud-send-files.ts), so when the bot goes back, a file the other place still holds as it was then is known to be
// untouched there, whatever its date says. A file with no line is one nobody can say that of. A line `[old, new, "now"]`
// is a file a move gave the spelling its name has in the other place: what was written down of it goes on under that.
import { appendFileSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "./atomic.ts";

const FOLDER = "move-files";
const SHA = /^[a-f0-9]{64}$/u;
/** Written again without the lines that no longer count once there are this many more of them than files. */
const SPARE_LINES = 1_000;
const fileOf = (dataDir: string, botId: string) => join(dataDir, cameFile(botId));
const line = (path: string, sha256: string, left = false) => `${JSON.stringify(left ? [path, sha256, "left"] : [path, sha256])}\n`;
const whole = ({ came, left }: Pick<Moved, "came" | "left">) => [...came].map(([path, sha256]) => line(path, sha256)).join("") + [...left].map(([path, sha256]) => line(path, sha256, true)).join("");

/** `came`: what a move last put at each path here. `left`: what was there as the bot last left, but where a move put a file
 * since. `gone`: the paths written down that have no file here now. */
export interface Moved { came: Map<string, string>; left: Map<string, string>; gone: string[] }

// Without its line a file counts as unknown, and both are kept: never a reason to refuse it.
function append(dataDir: string, botId: string, text: string): void {
  try {
    mkdirSync(join(dataDir, FOLDER), { recursive: true, mode: 0o700 });
    appendFileSync(fileOf(dataDir, botId), text, { mode: 0o600 });
  } catch {}
}

/** Said only once the file is stored: a line for one that never was would take an older file for this one. */
export const recordCame = (dataDir: string, botId: string, path: string, sha256: string): void => append(dataDir, botId, line(path, sha256));

/** A move gave the file at `was` this name. */
export const recordRenamed = (dataDir: string, botId: string, was: string, path: string): void => append(dataDir, botId, `${JSON.stringify([was, path, "now"])}\n`);

/** Goes with the bot when it is deleted here (host/delete-leftovers.ts). */
export const cameFile = (botId: string) => join(FOLDER, `${botId}.ndjson`);

/** The bot left with these files, each of which stands at its own path where it went: nothing else is written down as what it
 * left with. `present`: every file it has here. */
export function recordLeft(dataDir: string, botId: string, files: ReadonlyArray<{ path: string; sha256: string }>, present: ReadonlySet<string>): void {
  const { came } = movedOf(dataDir, botId, present);
  // Without it they count as unknown, as above.
  try {
    mkdirSync(join(dataDir, FOLDER), { recursive: true, mode: 0o700 });
    writeFileAtomic(fileOf(dataDir, botId), whole({ came, left: new Map(files.map(({ path, sha256 }) => [path, sha256] as const)) }), { mode: 0o600 });
  } catch {}
}

/** The bot is about to leave again: what it left with the last time says nothing any more of a file it has now. */
export function forgetLeft(dataDir: string, botId: string, present: ReadonlySet<string>): void {
  const { came, left } = movedOf(dataDir, botId);
  const kept = new Map([...left].filter(([path]) => !present.has(path)));
  if (kept.size === left.size) return;
  const text = whole({ came, left: kept });
  // Never kept because it could not be written again: a record that stays wrong would set a file aside, one that is gone keeps both.
  try { writeFileAtomic(fileOf(dataDir, botId), text, { mode: 0o600 }); } catch { try { unlinkSync(fileOf(dataDir, botId)); } catch {} }
}

/** `present`: the bot's files here now; written again, the record keeps only theirs. */
export function movedOf(dataDir: string, botId: string, present?: ReadonlySet<string>): Moved {
  const came = new Map<string, string>(), left = new Map<string, string>();
  let lines: string[];
  try { lines = readFileSync(fileOf(dataDir, botId), "utf8").split("\n"); } catch { return { came, left, gone: [] }; }
  for (const entry of lines) {
    // A line a crash cut short is left out.
    try {
      const [path, sha256, kind] = JSON.parse(entry) as [unknown, unknown, unknown];
      if (typeof path !== "string" || typeof sha256 !== "string") continue;
      if (kind === "now") {
        for (const kept of [came, left]) { const held = kept.get(path); kept.delete(path); if (held) kept.set(sha256, held); else kept.delete(sha256); }
        continue;
      }
      if (!SHA.test(sha256)) continue;
      if (kind === "left") left.set(path, sha256);
      else { came.set(path, sha256); left.delete(path); }
    } catch {}
  }
  const gone = present ? [...new Set([...came.keys(), ...left.keys()])].filter((path) => !present.has(path)) : [];
  if (lines.length > 2 * (came.size + left.size - gone.length) + SPARE_LINES) {
    const spellings = new Set(Array.from(present ?? [], (path) => path.normalize("NFC").toLowerCase()));
    for (const path of gone) {
      if (spellings.has(path.normalize("NFC").toLowerCase())) continue;
      came.delete(path);
      left.delete(path);
    }
    try { writeFileAtomic(fileOf(dataDir, botId), whole({ came, left }), { mode: 0o600 }); } catch {}
  }
  for (const path of gone) { came.delete(path); left.delete(path); }
  return { came, left, gone };
}
