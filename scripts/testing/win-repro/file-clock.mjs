// Temporary (experiment branch only): how far ahead of Date.now() the system dates a new file.
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const folder = mkdtempSync(join(tmpdir(), "file-clock-"));
const rounds = 2_000;
let largest = -Infinity, smallest = Infinity, wholeMsAhead = 0, ahead = 0, beforeStart = 0;
for (let i = 0; i < rounds; i++) {
  const f = join(folder, `f${i}`);
  const before = Date.now();
  writeFileSync(f, "x");
  const c = statSync(f).ctimeMs;
  const after = Date.now();
  largest = Math.max(largest, c - after);
  smallest = Math.min(smallest, c - after);
  if (c >= after + 1) wholeMsAhead++;
  if (c > after) ahead++;
  if (c < before) beforeStart++;
}
rmSync(folder, { recursive: true, force: true });
console.log(JSON.stringify({ node: process.version, platform: process.platform, rounds, largestAheadMs: largest, atLeastOneMsAhead: wholeMsAhead, ahead, smallestMs: smallest, datedBeforeTheWrite: beforeStart }));
