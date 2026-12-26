import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";

import type { OwnerText } from "./bots-text.ts";
import { openRegistryDb } from "./registry-db.ts";
import { loadCompareSliced } from "./registry-load-compare.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const run of cleanup.splice(0).reverse()) await run(); });

const THREADS = 1_000;
const threadId = (index: number) => `thread-${String(index).padStart(4, "0")}`;
/** Every fourth thread is archived, so the list the app shows is another one than the rows in order. */
const record = (index: number) => JSON.stringify({ threadId: threadId(index), title: `Thread ${index}`, createdAt: 5_000 - (index % 7), ...(index % 4 ? {} : { archivedAt: 9_000 }) });

/** One bot's threads in registry.db and as bots.json holds them, compared step by step. */
function compare(change: (db: DatabaseSync) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), "load-compare-"));
  cleanup.push(() => removeTempDir(dir));
  const db = openRegistryDb(dir);
  cleanup.push(() => db.close());
  const insert = db.prepare("INSERT INTO threads (thread_id, owner_kind, owner_id, seq, record) VALUES (?, 'bot', 'ada', ?, ?)");
  db.exec("BEGIN");
  for (let index = 0; index < THREADS; index++) insert.run(threadId(index), index, record(index));
  db.exec("COMMIT");
  change(db);
  const order = Array.from({ length: THREADS }, (_, index) => index);
  const owner: OwnerText = { id: "ada", head: "", tail: "", split: true, tasks: order.map(record), ids: order.map(threadId), objects: undefined };
  let read = 0;
  const counted = { prepare: (sql: string) => {
    const statement = db.prepare(sql);
    return { all: (...values: Parameters<typeof statement.all>) => { const rows = statement.all(...values); read += rows.length; return rows; } };
  } } as unknown as DatabaseSync;
  const work = loadCompareSliced(counted, { bots: { owners: [owner], identity: "same" } as never }, { bots: "same" }, true);
  const reads: number[] = [];
  for (;;) {
    read = 0;
    const step = work.next();
    reads.push(read);
    if (step.done) return { outcome: step.value, reads };
  }
}

it("compares a bot's thousands of threads without a step that reads more than 200 rows, and finds a difference on any page", () => {
  const same = compare();
  expect(same.outcome).toMatchObject({ result: "clean", counts: { compared: THREADS, mismatches: 0, missing: 0, extra: 0, order: 0, listOrder: 0 } });
  expect(Math.max(...same.reads)).toBe(200);

  const changed = compare((db) => {
    db.prepare("UPDATE threads SET record = ? WHERE thread_id = ?").run(record(0), threadId(950));
    db.prepare("DELETE FROM threads WHERE thread_id = ?").run(threadId(400));
    db.prepare("UPDATE threads SET seq = ? WHERE thread_id = ?").run(700, threadId(300));
    db.prepare("INSERT INTO threads (thread_id, owner_kind, owner_id, seq, record) VALUES ('thread-more', 'bot', 'ada', ?, '{}')").run(THREADS);
  });
  expect(changed.outcome).toEqual({ result: "wrong", wrongFiles: ["bots"], counts: { ...same.outcome.counts, compared: THREADS - 1, mismatches: 1, missing: 1, extra: 1, order: 1, listOrder: 1 } });
  expect(Math.max(...changed.reads)).toBe(200);
});
