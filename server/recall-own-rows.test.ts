import { mkdirSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { withoutSearchMarks } from "./cjk-search.ts";
import { DATA_DIR } from "./config.ts";
import { everyMatchSql, ownRowsSql } from "./message-db-recall.ts";
import { closeMessageDb, deleteThread, insertMessage, prepared, recallMatchTerm, recallMessages, recallTerms, updateMessage, type RecallRange } from "./message-db.ts";
import type { Message } from "./store.ts";

/** The query as it was when it read every bot's matches, kept verbatim to be compared with. */
function recallBefore(query: string, threadIds: readonly string[], limit: number, range: RecallRange | undefined) {
  const match = recallTerms(query).map(recallMatchTerm).filter(Boolean).join(" OR ");
  const window = [range?.since === undefined ? "" : " AND m.at >= ?", range?.until === undefined ? "" : " AND m.at <= ?"].join("");
  return (prepared(
    "SELECT m.thread_id, m.id, m.at, m.role, m.kind, json_extract(m.json, '$.from.name') AS from_name, " +
      "json_extract(m.json, '$.peerAsk.name') AS peer_name, substr(m.text, 1, 160) AS head, " +
      "snippet(messages_fts, 0, '[', ']', '…', 48) AS snippet " +
      "FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid " +
      `WHERE messages_fts MATCH ? AND m.kind IN ('text', 'digest') AND m.thread_id IN (${threadIds.map(() => "?").join(", ")})${window} ` +
      "ORDER BY (m.kind = 'digest'), bm25(messages_fts), m.at DESC LIMIT ?",
  ).all(match, ...threadIds, ...[range?.since, range?.until].filter((at) => at !== undefined), limit) as Array<{ thread_id: string; id: string; at: number; role: string; snippet: string }>)
    .map((row) => ({ threadId: row.thread_id, messageId: row.id, at: row.at, role: row.role, snippet: withoutSearchMarks(row.snippet).replace(/\s+/g, " ").trim() }));
}

/** A fixed sequence, so a failure repeats. */
function sequence(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state % below;
  };
}

const WORDS = "deploy webhook calendar retry invoice pricing audit release review budget meeting schedule 预算 审批 结果".split(" ");
const text = (next: (below: number) => number) => Array.from({ length: 1 + next(9) }, () => WORDS[next(WORDS.length)]).join(" ");

beforeEach(() => {
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
});

describe("recall, against the query it replaces", () => {
  const plans = { few: 0, many: 0 };
  const within = (at: number, range: RecallRange | undefined) => at >= (range?.since ?? 0) && at <= (range?.until ?? Infinity);
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    it(`gives the same lines in the same order, for small and large owners, through edits and deletes (seed ${seed})`, () => {
      const next = sequence(seed);
      const stored = new Map<string, Message[]>();
      // Few distinct times and short texts: equal scores and equal times are where two plans could order differently.
      const line = (id: string): Message => ({ id, role: next(2) ? "user" : "bot", kind: next(8) ? "text" : "digest", text: text(next), at: 1_000 + next(20) } as Message);
      let made = 0;
      for (let round = 0; round < 12; round++) {
        for (let i = 0; i < 40; i++) {
          const thread = `t${next(24)}`, message = line(`m${made++}`);
          insertMessage(thread, message);
          stored.set(thread, [...(stored.get(thread) ?? []), message]);
        }
        for (const thread of [`t${next(24)}`, `t${next(24)}`]) {
          const old = stored.get(thread)?.[0];
          if (old) updateMessage(thread, { ...old, text: text(next) });
        }
        if (next(3) === 0) { const gone = `t${next(24)}`; deleteThread(gone); stored.delete(gone); }
        for (let question = 0; question < 6; question++) {
          const threads = Array.from({ length: question % 2 ? 1 + next(3) : 10 + next(14) }, () => `t${next(24)}`);
          const range = [undefined, { since: 1_008 }, { until: 1_012 }, { since: 1_004, until: 1_015 }][next(4)];
          const query = text(next), limit = 1 + next(12);
          const { newest } = prepared("SELECT max(rowid) AS newest FROM messages").get() as { newest: number };
          const held = threads.flatMap((thread) => stored.get(thread) ?? []).filter((message) => within(message.at, range)).length;
          plans[held < Math.ceil(newest / 4) ? "few" : "many"]++;
          expect(recallMessages(query, threads, limit, range, "any").map(({ threadId, messageId, at, role, snippet }) => ({ threadId, messageId, at, role, snippet })))
            .toEqual(recallBefore(query, threads, limit, range));
        }
      }
    });
  }

  it("compared both ways of reading", () => {
    expect(plans.few).toBeGreaterThan(100);
    expect(plans.many).toBeGreaterThan(100);
  });
});

describe("whose rows recall reads", () => {
  it.each([
    ["without a time window", "", /^SEARCH o USING COVERING INDEX messages_thread_at \(thread_id=\?\)$/],
    ["inside a time window", " AND at >= ?", /^SEARCH o USING COVERING INDEX messages_thread_at \(thread_id=\? AND at>\?\)$/],
  ])("tests a match against the bot's own row numbers before it reads the message, with one run of the match, %s", (_, window, ownRow) => {
    recallMessages("anything", ["t1"]);
    const plan = (prepared(`EXPLAIN QUERY PLAN ${ownRowsSql(window)}`).all('"deploy"', '["t1"]', ...(window ? [1] : []), 12) as Array<{ detail: string }>).map((step) => step.detail);
    // "0:=M1" would be one lookup of the match for every row number.
    expect(plan[0]).toBe("SCAN messages_fts VIRTUAL TABLE INDEX 0:M1");
    const own = plan.findIndex((step) => ownRow.test(step));
    expect(own).toBeGreaterThan(0);
    expect(plan.findIndex((step) => step.startsWith("SEARCH m "))).toBeGreaterThan(own);
  });

  it.each([["few", 1], ["all", 80]])("runs the match once and reads no table or index from end to end, for a bot with %s of the messages", (_, owned) => {
    for (let i = 0; i < 80; i++) insertMessage(i < owned ? "mine" : "other", { id: `m${i}`, role: "user", kind: "text", text: "deploy the webhook", at: i } as Message);
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    let asked: string[];
    try {
      recallMessages("webhook", ["mine"], 12, undefined, "any");
      asked = prepare.mock.calls.map(([sql]) => sql);
    } finally {
      prepare.mockRestore();
    }
    const steps = asked.map((sql) => (prepared(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((step) => step.detail));
    expect(steps.flat().filter((step) => /^SCAN (messages|m|o)\b(?!_)/.test(step))).toEqual([]);
    expect(steps.map(([first]) => first).filter((step) => step?.includes("messages_fts"))).toEqual(["SCAN messages_fts VIRTUAL TABLE INDEX 0:M1"]);
    expect(asked.filter((sql) => sql.includes("count(*)")), "counts no further than it must").toEqual([expect.stringMatching(/ LIMIT \?\)$/)]);
  });

  it.each([["no messages", "nobody", undefined], ["no message in the window", "mine", { since: 90 }]])("never runs the match for a bot with %s", (_, thread, range) => {
    for (let i = 0; i < 80; i++) insertMessage("mine", { id: `m${i}`, role: "user", kind: "text", text: "deploy the webhook", at: i } as Message);
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    try {
      expect(recallMessages("webhook", [thread], 12, range, "any")).toEqual([]);
      expect(prepare.mock.calls.map(([asked]) => asked).filter((asked) => asked.includes("MATCH"))).toEqual([]);
    } finally {
      prepare.mockRestore();
    }
  });

  it.each([
    ["19 of 80 messages", 19, undefined, ownRowsSql()],
    ["20 of 80 messages", 20, undefined, everyMatchSql()],
    ["all messages, 19 of them in the window", 80, { since: 61 }, ownRowsSql(" AND at >= ?")],
    ["all messages, 20 of them in the window", 80, { until: 19 }, everyMatchSql(" AND at <= ?")],
  ])("a bot with %s asks once, the way that suits them", (_, owned, range, sql) => {
    for (let i = 0; i < 80; i++) insertMessage(i < owned ? "mine" : "other", { id: `m${i}`, role: "user", kind: "text", text: "deploy the webhook", at: i } as Message);
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    try {
      expect(recallMessages("webhook", ["mine"], 12, range, "any")).toHaveLength(12);
      expect(prepare.mock.calls.map(([asked]) => asked).filter((asked) => asked.includes("messages_fts MATCH"))).toEqual([sql]);
    } finally {
      prepare.mockRestore();
    }
  });
});

it("still recalls for a bot with more threads than one statement takes parameters", () => {
  insertMessage("t39999", { id: "m1", role: "user", kind: "text", text: "deploy the webhook", at: 1 } as Message);
  const threads = Array.from({ length: 40_000 }, (_, i) => `t${i}`);
  expect(recallMessages("webhook", threads, 12, undefined, "any").map((hit) => hit.messageId)).toEqual(["m1"]);
});
