import { deepStrictEqual, equal, match } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "../server/store.ts";

const count = Number(process.argv[2] ?? 100_000);
if (!Number.isSafeInteger(count) || count < 1) throw new Error("message count must be a positive integer");
const directory = mkdtempSync(join(tmpdir(), "omb-subagent-recovery-bench-"));
const previousDataDir = process.env.OMB_DATA_DIR;
process.env.OMB_DATA_DIR = directory;
const db = await import("../server/message-db.ts");
const measure = (read: () => unknown) => {
  const samples: number[] = [];
  for (let i = 0; i < 11; i++) {
    const start = performance.now();
    read();
    samples.push(performance.now() - start);
  }
  return Number(samples.sort((a, b) => a - b)[5]!.toFixed(3));
};

try {
  const text = "Synthetic conversation history. ".repeat(32);
  for (let start = 0; start < count; start += 1_000) {
    const messages: Message[] = Array.from({ length: Math.min(1_000, count - start) }, (_, offset) => {
      const i = start + offset, id = `message-${i}`;
      const helper = i % 10 === 0;
      return {
        id, role: "bot", kind: helper ? "subagent" : "text", at: i, parentId: offset ? `message-${i - 1}` : null,
        ...(helper ? { subagent: { agentId: id, parentItemId: id, description: "Synthetic helper", status: i % 10_000 === 0 ? "running" : "done",
          startedAt: i, entries: [{ kind: "text", text }] } } : { text }),
      };
    });
    db.importThread(`thread-${start}`, messages, messages.at(-1)!.id);
  }
  db.prepared("DROP INDEX messages_open_subagent").run();
  db.prepared("PRAGMA wal_checkpoint(TRUNCATE)").all();
  const baseline = db.openSubagentMessages();
  equal(baseline.length, Math.ceil(count / 10_000));
  const beforeMs = measure(db.openSubagentMessages);
  db.closeMessageDb();
  const start = performance.now();
  const indexed = db.openSubagentMessages();
  const upgradeOpenMs = Number((performance.now() - start).toFixed(3));
  deepStrictEqual(indexed, baseline);
  const afterMs = measure(db.openSubagentMessages);
  const plan = db.prepared(`EXPLAIN QUERY PLAN ${db.OPEN_SUBAGENT_MESSAGES_SQL}`).all().map((row) => row.detail).join("; ");
  match(plan, /USING INDEX messages_open_subagent/);
  console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, messages: count,
    runningHelpers: indexed.length, beforeMedianMs: beforeMs, afterMedianMs: afterMs, upgradeOpenMs, plan,
    scope: "Synthetic file-backed recovery query; upgradeOpenMs includes reopening and building the index. Not total app startup time." }));
} finally {
  db.closeMessageDb();
  if (previousDataDir === undefined) delete process.env.OMB_DATA_DIR;
  else process.env.OMB_DATA_DIR = previousDataDir;
  rmSync(directory, { recursive: true, force: true });
}
