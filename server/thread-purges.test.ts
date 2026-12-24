import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { appendMessage, closeMessageDb, deleteThreads, importThread, prepared, readThread } from "./message-db.ts";
import type { Message } from "./store.ts";
import { ensureThreadPurges, THREAD_PURGES_TABLE } from "./thread-purges.ts";

const row = (id: string, text: string): Message => ({ id, at: 1, role: "user", kind: "text", text });
const queued = () => prepared(`SELECT thread_id FROM ${THREAD_PURGES_TABLE}`).all();

beforeEach(() => {
  closeMessageDb(); rmSync(DATA_DIR, { recursive: true, force: true }); mkdirSync(DATA_DIR, { recursive: true });
});

describe("the thread_purges table in the real messages.db", () => {
  it("is made when the file is opened, with the three columns, and leaves user_version alone", () => {
    appendMessage("thread", row("m1", "hello"));
    const columns = prepared(`PRAGMA table_info(${THREAD_PURGES_TABLE})`).all().map((column) => `${column.name}:${column.type}:${column.pk}`);
    expect(columns).toEqual(["thread_id:TEXT:1", "requested_at:INTEGER:0", "attempts:INTEGER:0"]);
    expect(prepared("PRAGMA user_version").get()).toEqual({ user_version: 0 });
  });

  it("opening again keeps the table and whatever it holds", () => {
    appendMessage("thread", row("m1", "hello"));
    prepared(`INSERT INTO ${THREAD_PURGES_TABLE}(thread_id, requested_at) VALUES ('gone', 5)`).run();
    closeMessageDb();
    expect(queued()).toEqual([{ thread_id: "gone" }]);
    const db = new DatabaseSync(join(DATA_DIR, "messages.db"));
    try { ensureThreadPurges(db); ensureThreadPurges(db); } finally { db.close(); }
    expect(prepared(`SELECT thread_id, requested_at, attempts FROM ${THREAD_PURGES_TABLE}`).all()).toEqual([{ thread_id: "gone", requested_at: 5, attempts: 0 }]);
  });

  it("a file an older release made gains the table, and its transcripts are untouched", () => {
    appendMessage("thread", row("m1", "hello"));
    prepared(`DROP TABLE ${THREAD_PURGES_TABLE}`).run();
    closeMessageDb();
    expect(readThread("thread", "").messages).toEqual([row("m1", "hello")]);
    expect(queued()).toEqual([]);
  });

  it("nothing queues a purge: a delete removes the transcript at once, and an import writes no row", () => {
    appendMessage("doomed", row("m1", "hello"));
    appendMessage("kept", row("m2", "still here"));
    deleteThreads(["doomed"]);
    importThread("imported", [row("m3", "from a backup")], "m3");
    expect(queued()).toEqual([]);
    expect(readThread("doomed", "").messages).toEqual([]);
    expect(readThread("kept", "").messages).toEqual([row("m2", "still here")]);
    expect(readThread("imported", "").messages).toEqual([row("m3", "from a backup")]);
  });
});
