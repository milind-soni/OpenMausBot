import { randomUUID } from "node:crypto";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { createAttachmentNameIndex } from "./message-db-attachment-names.ts";

function world() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE messages (thread_id TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (thread_id, id))");
  const statements = new Map<string, StatementSync>();
  const prepare = (sql: string) => { let statement = statements.get(sql); if (!statement) statements.set(sql, statement = db.prepare(sql)); return statement; };
  /** What a reopened connection looks like to the index: new statements. */
  const reopen = () => statements.clear();
  const index = createAttachmentNameIndex({ prepare });
  /** The first 40 are named by the rows made here; the last three only by the writes a test makes. */
  const names = Array.from({ length: 43 }, () => `${randomUUID()}.png`);
  const json = (n: number) => JSON.stringify({ text: `row ${n}`, attachments: [{ path: `/data/attachments/${names[n % 40]}` }], ...(n % 7 === 0 ? { also: names[(n * 3) % 40] } : {}) });
  const put = (threadId: string, id: string, body: string) => {
    prepare("INSERT INTO messages (thread_id, id, json) VALUES (?, ?, ?) ON CONFLICT (thread_id, id) DO UPDATE SET json = excluded.json").run(threadId, id, body);
    index.written(threadId, id, body);
  };
  const removeThread = (threadId: string) => { prepare("DELETE FROM messages WHERE thread_id = ?").run(threadId); index.threadsDeleted([threadId]); };
  put("early", "only", JSON.stringify({ path: names[40] }));
  for (let n = 0; n < 1_600; n++) put(`t${n % 23}`, `m${n}`, json(n));
  /** Every name's threads, from this index and from one built in one pass over the rows as they are now. */
  const answers = () => {
    const own = new Map<string, StatementSync>();
    const fresh = createAttachmentNameIndex({ prepare: (sql) => { let statement = own.get(sql); if (!statement) own.set(sql, statement = db.prepare(sql)); return statement; } });
    return names.map((name) => [index.threadsFor(name).sort(), fresh.threadsFor(name).sort()]);
  };
  return { index, names, json, put, removeThread, answers, reopen };
}

const turn = () => new Promise((resolve) => setImmediate(resolve));

describe("the attachment-name index built in slices", () => {
  it("lets other work run between slices and ends with the index one pass would build, through writes and deletes meanwhile", async () => {
    const w = world();
    let between = 0;
    const ready = w.index.ready()!;
    const counting = (async () => { while (w.index.ready() !== null) { between++; await turn(); } })();
    await turn();
    expect(w.index.builds).toBe(0);
    // A row the build has read, one it has not reached, and a new one.
    w.put("early", "only", JSON.stringify({ text: "names nothing now" }));
    w.put("t1", "m1", JSON.stringify({ path: `/a/${w.names[41]}` }));
    w.put("t20", "m1580", JSON.stringify({ path: `/a/${w.names[42]}` }));
    w.put("t99", "new", JSON.stringify({ path: w.names[5] }));
    await turn();
    w.removeThread("t4");
    w.put("t5", "m5", JSON.stringify({ path: w.names[0] }));
    await ready;
    await counting;
    expect(between).toBeGreaterThan(1);
    expect(w.index.builds).toBe(1);
    for (const [found, fresh] of w.answers()) expect(found).toEqual(fresh);
    expect(w.index.threadsFor(w.names[40]!)).toEqual([]);
    expect(w.index.threadsFor(w.names[41]!)).toEqual(["t1"]);
    expect(w.index.threadsFor(w.names[42]!)).toEqual(["t20"]);
    expect(w.index.threadsFor(w.names[5]!)).toContain("t99");
    expect(w.index.threadsFor(w.names[1]!)).not.toContain("t4");
  });

  it("finishes a build under way at once when a query cannot wait", async () => {
    const w = world();
    void w.index.ready();
    await turn();
    expect(w.index.builds).toBe(0);
    for (const [found, fresh] of w.answers()) expect(found).toEqual(fresh);
    expect(w.index.builds).toBe(1);
    expect(w.index.ready()).toBeNull();
  });

  it("starts a build over when the database is reopened under it", async () => {
    const w = world();
    const ready = w.index.ready()!;
    await turn();
    w.reopen();
    w.removeThread("t6");
    await ready;
    for (const [found, fresh] of w.answers()) expect(found).toEqual(fresh);
    expect(w.index.builds).toBe(1);
  });

  it("stops a build when reset, and the next query builds from the rows there then", async () => {
    const w = world();
    const ready = w.index.ready()!;
    await turn();
    w.index.reset();
    w.removeThread("t3");
    await ready;
    expect(w.index.builds).toBe(0);
    for (const [found, fresh] of w.answers()) expect(found).toEqual(fresh);
    expect(w.index.builds).toBe(1);
  });
});
