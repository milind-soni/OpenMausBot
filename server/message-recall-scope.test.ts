import { mkdirSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { closeMessageDb, deleteThread, insertMessage, prepared, recallMessages, updateMessage, withCommandReceipt, type RecallRange } from "./message-db.ts";
import { MATCHES_IN_THREADS } from "./message-recall-scope.ts";
import type { Message } from "./store.ts";

const THREADS = 20;
const ROWS_EACH = 20;
const thread = (n: number) => `thread-${n}`;
const everyThread = Array.from({ length: THREADS }, (_, n) => thread(n));

/** Rows of every thread interleave. Every fourth text repeats with the same time, so its hits tie on rank and time. */
function seed(): void {
  withCommandReceipt("fixture", "seed", () => {
    for (let i = 0; i < ROWS_EACH; i++) for (let t = 0; t < THREADS; t++) {
      const kind = i % 5 === 1 ? "activity" : i % 5 === 4 ? "digest" : "text";
      const text = i % 4 === 0 ? "the invoice was sent" : `invoice ${"padding ".repeat(i % 7)}for customer ${t}${i === 7 && t === 3 ? " zebra" : ""}`;
      insertMessage(thread(t), { id: `m-${t}-${i}`, role: i % 2 ? "bot" : "user", kind, text, at: i % 4 === 0 ? 1_000 : 1_000 + i } as Message);
    }
    return "";
  }, 1);
}

/** The ids the plain query returns: every match is read, then kept or dropped by its thread. */
function plainRecall(match: string, threadIds: readonly string[], limit: number, range: RecallRange = {}): string[] {
  return prepared(
    "SELECT m.id FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid WHERE messages_fts MATCH ? AND m.kind IN ('text', 'digest') " +
      `AND m.thread_id IN (${threadIds.map(() => "?").join(", ")}) AND m.at BETWEEN ? AND ? ORDER BY (m.kind = 'digest'), bm25(messages_fts), m.at DESC LIMIT ?`,
  ).all(match, ...threadIds, range.since ?? 0, range.until ?? Number.MAX_SAFE_INTEGER, limit).map((row) => String(row.id));
}

/** Runs one recall and returns its hits with the SQL of the statement that read them. */
function recallWithSql(...args: Parameters<typeof recallMessages>): { hits: string[]; sql: string } {
  prepared("SELECT 1");
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  try {
    const hits = recallMessages(...args).map((hit) => hit.messageId);
    return { hits, sql: prepare.mock.calls.map(([sql]) => sql).find((sql) => sql.includes("snippet(")) ?? "" };
  } finally { prepare.mockRestore(); }
}

beforeEach(() => {
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
});

describe("recall within a bot's threads", () => {
  it("returns the plain query's hits in the plain query's order, whichever way it runs", () => {
    seed();
    const scopes = [[thread(3)], [thread(7), thread(3)], [thread(3), "no-such-thread"], everyThread.slice(0, 10), everyThread];
    const ways = new Set<boolean>();
    for (const scope of scopes) for (const limit of [3, 12, 1_000]) for (const range of [undefined, { since: 1_003 }, { since: 1_000, until: 1_010 }]) {
      const { hits, sql } = recallWithSql("invoice", scope, limit, range, "any");
      ways.add(sql.includes(MATCHES_IN_THREADS));
      expect(hits).toEqual(plainRecall('"invoice"*', scope, limit, range));
      expect(hits.length).toBeGreaterThan(0);
    }
    expect(ways).toEqual(new Set([true, false]));
  });

  it("joins only the bot's own matches when its threads are a small part of the account", () => {
    seed();
    const { sql } = recallWithSql("invoice", [thread(3)], 12, undefined, "any");
    expect(sql).toContain(MATCHES_IN_THREADS);
    const joined = (filter: string, ...params: string[]) => prepared(`SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH ?${filter}`).get('"invoice"*', ...params)?.n;
    expect(joined("")).toBe(THREADS * ROWS_EACH);
    expect(joined(MATCHES_IN_THREADS, JSON.stringify([thread(3)]))).toBe(ROWS_EACH);
    const plan = prepared(`EXPLAIN QUERY PLAN ${sql}`).all('"invoice"*', JSON.stringify([thread(3)]), thread(3), 12).map((row) => String(row.detail));
    expect(plan[0]).toMatch(/^SCAN messages_fts VIRTUAL TABLE/);
    expect(plan.join("\n")).toMatch(/SEARCH messages USING COVERING INDEX \w+ \(thread_id=\?\)/);
  });

  it("does not list the rows of a bot that owns most of the account, nor for a word few messages have", () => {
    seed();
    expect(recallWithSql("invoice", everyThread, 12, undefined, "any").sql).not.toContain(MATCHES_IN_THREADS);
    const rare = recallWithSql("zebra", [thread(3)], 12, undefined, "any");
    expect(rare.sql).not.toContain(MATCHES_IN_THREADS);
    expect(rare.hits).toEqual(["m-3-7"]);
  });

  it("never returns another thread's match, and follows edits and deletes at once", () => {
    seed();
    insertMessage(thread(4), { id: "private", role: "user", kind: "text", text: "invoice invoice invoice", at: 9_000 });
    const own = () => recallWithSql("invoice", [thread(3)], 1_000, undefined, "any");
    expect(own().sql).toContain(MATCHES_IN_THREADS);
    expect(own().hits.every((id) => id.startsWith("m-3-"))).toBe(true);
    updateMessage(thread(3), { id: "m-3-0", role: "user", kind: "text", text: "nothing here", at: 1_000 });
    expect(own().hits).not.toContain("m-3-0");
    deleteThread(thread(3));
    expect(own().hits).toEqual([]);
  });

  it("answers an account with no messages", () => {
    expect(recallMessages("invoice", [thread(1)], 12, undefined, "any")).toEqual([]);
  });
});
