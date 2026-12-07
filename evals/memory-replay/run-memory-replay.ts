import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { out: { type: "string" }, seed: { type: "string" }, turns: { type: "string" } } });
const home = mkdtempSync(join(tmpdir(), "omb-memory-replay-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.OMB_DATA_DIR = join(home, "data");

try {
  const { DEFAULT_SHAPE } = await import("./conversation.ts");
  const { replayMemory } = await import("./replay.ts");
  const shape = {
    ...DEFAULT_SHAPE,
    ...(values.seed ? { seed: Number(values.seed) } : {}),
    ...(values.turns ? { turns: Number(values.turns) } : {}),
  };
  const report = replayMemory("replay-bot", shape);
  const out = resolve(values.out ?? join(fileURLToPath(new URL("../reports/runs", import.meta.url)), `memory-replay-${shape.seed}.json`));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ ...report, forgetting: { ...report.forgetting, neverRecalled: report.forgetting.neverRecalled.length } }, null, 2)}\n`);
} finally {
  // Windows refuses to delete a database file that is still open.
  (await import("../../server/message-db.ts")).closeMessageDb();
  rmSync(home, { recursive: true, force: true });
}
