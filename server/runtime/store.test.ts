import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { openRuntimeStore, type RuntimeStore } from "./store.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { TERMINAL, type Assignment } from "./types.ts";

function assignment(id: string, patch: Partial<Assignment> = {}): Assignment {
  return {
    id, rootId: id, depth: 0,
    origin: { kind: "person", source: "chat", quote: "Ship it" },
    requester: { kind: "person", threadId: "chief-chat" },
    assignee: { botId: "chief", destination: { kind: "standing_thread", threadId: "chief-chat" } },
    mode: "work", reply: "resume", brief: "Ship it", status: "queued", level: "ask", levelSource: "own",
    executions: 0, restarts: 0, createdAt: 1_000, lastActivityAt: 1_000, result: "", rework: false, version: 1,
    ...patch,
  };
}

const child = (id: string, parent: Assignment, patch: Partial<Assignment> = {}) =>
  assignment(id, { rootId: parent.rootId, parentId: parent.id, depth: parent.depth + 1,
    requester: { kind: "bot_turn", botId: parent.assignee.botId, threadId: parent.assignee.destination.threadId },
    assignee: { botId: "builder", destination: { kind: "work_thread", threadId: `${id}-thread` } }, ...patch });

const stores: RuntimeStore[] = [];
const open = (path = ":memory:") => { const s = openRuntimeStore(path); stores.push(s); return s; };
afterEach(() => { for (const s of stores.splice(0)) s.close(); });

describe("runtime store", () => {
  it("round-trips a queued reply check while older readers see a no-replay running row", async () => {
    const directory = mkdtempSync(join(tmpdir(), "reply-storage-")), file = join(directory, "runtime.db");
    const store = openRuntimeStore(file);
    const root = assignment("root", { evidence: { replyCheck: { key: "a".repeat(64), attempt: 2, reason: "tool", selectedAt: 1000, dueAt: 16000,
      taskCheck: { botId: "chief", threadId: "chief-chat", requestId: "request", rule: false, json: true } } }, continuation: { note: "Check", count: 1 } });
    try {
      store.insert(root, { kind: "enqueued" }); expect(store.get(root.id)).toEqual(root);
      const db = new DatabaseSync(file, { readOnly: true });
      try { expect(JSON.parse(String(db.prepare("SELECT json FROM assignments WHERE id = ?").get(root.id)!.json))).toMatchObject({ status: "running", restart: "rerun" }); }
      finally { db.close(); }
    } finally { store.close(); await removeTempDir(directory); }
  });

  it("round-trips a row with its event, and reads children in createdAt order", () => {
    const store = open();
    const root = assignment("root", { status: "running", startedAt: 1_000, budgets: { since: 1_000, requests: 0, executions: 1, wakes: 0 } });
    store.insert(root, { kind: "enqueued", at: 1_000, detail: "queued" });
    expect(store.get("root")).toEqual(root);
    const late = child("late", root, { createdAt: 3_000 });
    const early = child("early", root, { createdAt: 2_000 });
    store.insert(late, { kind: "enqueued", at: 3_000 });
    store.insert(early, { kind: "enqueued", at: 2_000 });
    expect(store.children("root").map(c => c.id)).toEqual(["early", "late"]);
    expect(store.root("late")?.id).toBe("root");
    expect(store.root("missing")).toBeUndefined();
    early.status = "running"; early.startedAt = 2_500; early.executions = 1;
    store.update(early, { kind: "started", at: 2_500, detail: "running: turn 1" });
    expect(store.get("early")).toEqual(early);
    delete early.startedAt;
    store.update(early);
    expect(store.get("early")?.startedAt).toBeUndefined();
    expect(store.events("early").map(e => [e.kind, e.detail])).toEqual([["enqueued", undefined], ["started", "running: turn 1"]]);
    expect(store.events("early").every(e => e.assignmentId === "early" && e.at > 0)).toBe(true);
    expect(() => store.update(assignment("ghost"))).toThrow(/does not exist/);
  });

  it("hands each reader its own copy of a row, and a changed row reads as its new text", () => {
    const store = open();
    const root = assignment("root", { status: "running" });
    store.insert(root, { kind: "enqueued", at: 1_000 });
    store.get("root")!.status = "failed";
    expect(store.get("root")?.status).toBe("running");
    root.status = "completed"; root.outcome = "done"; root.finishedAt = 5_000;
    store.update(root);
    expect(store.get("root")).toEqual(root);
  });

  it("filters all() by tree, liveness and requester thread", () => {
    const store = open();
    const a = assignment("a", { status: "completed", outcome: "done", finishedAt: 5_000 });
    const b = assignment("b", { requester: { kind: "person", threadId: "other-chat" }, createdAt: 2_000 });
    store.insert(a, { kind: "enqueued" });
    store.insert(b, { kind: "enqueued" });
    store.insert(child("a1", a, { status: "running" }), { kind: "enqueued" });
    expect(store.all().map(x => x.id)).toEqual(["a", "a1", "b"]);
    expect(store.all({ rootId: "a" }).map(x => x.id)).toEqual(["a", "a1"]);
    expect(store.all({ nonTerminal: true }).map(x => x.id)).toEqual(["a1", "b"]);
    expect(store.all({ ownerThreadId: "other-chat" }).map(x => x.id)).toEqual(["b"]);
    expect(store.all({ rootId: "a", nonTerminal: true }).map(x => x.id)).toEqual(["a1"]);
  });

  it("returns only unreported terminal IDs in creation and insertion order", () => {
    const store = open();
    const completed = { status: "completed", outcome: "done", finishedAt: 3_000 } as const;
    for (const row of [
      assignment("late", { ...completed, createdAt: 2_000 }),
      assignment("early", completed),
      assignment("same-time", completed),
      assignment("reported", { ...completed, reportedAt: 0 }),
      assignment("live"),
    ]) store.insert(row, { kind: "enqueued" });
    expect(store.unreportedTerminalIds()).toEqual(["early", "same-time", "late"]);
  });

  it("finds work in the same assignee thread from another root at or after the cutoff", () => {
    const store = open();
    const root = assignment("root");
    store.insert(root, { kind: "enqueued" });
    store.insert(child("same-root", root, { assignee: root.assignee, createdAt: 2_000 }), { kind: "enqueued" });
    store.insert(assignment("other-thread", {
      createdAt: 2_000,
      assignee: { botId: "chief", destination: { kind: "standing_thread", threadId: "other-chat" } },
    }), { kind: "enqueued" });
    store.insert(assignment("older", { createdAt: 1_999 }), { kind: "enqueued" });
    expect(store.hasOtherRootInThreadSince("chief-chat", 2_000, root.id)).toBe(false);

    store.insert(assignment("newer", { status: "completed", outcome: "done", createdAt: 2_000, finishedAt: 2_001 }), { kind: "enqueued" });
    expect(store.hasOtherRootInThreadSince("chief-chat", 2_000, root.id)).toBe(true);
    expect(store.hasOtherRootInThreadSince("chief-chat", 2_001, root.id)).toBe(false);
    expect(store.hasOtherRootInThreadSince("chief-chat", 2_000, "newer", true)).toBe(false);
    store.insert(assignment("last", { createdAt: 2_000 }), { kind: "enqueued" });
    expect(store.hasOtherRootInThreadSince("chief-chat", 2_000, "newer", true)).toBe(true);
  });

  it("joins nested transactions and rolls an inner failure back to its savepoint", () => {
    const store = open();
    const root = assignment("root");
    store.transaction(() => {
      store.insert(root, { kind: "enqueued" });
      expect(() => store.transaction(() => {
        store.insert(child("c", root), { kind: "enqueued" });
        throw new Error("inner");
      })).toThrow("inner");
      store.insert(child("d", root), { kind: "enqueued" });
    });
    expect(store.all().map(x => x.id)).toEqual(["root", "d"]);
    expect(() => store.transaction(() => {
      store.insert(child("e", root), { kind: "enqueued" });
      store.transaction(() => store.insert(child("f", root), { kind: "enqueued" }));
      throw new Error("outer");
    })).toThrow("outer");
    expect(store.all().map(x => x.id)).toEqual(["root", "d"]);
    expect(store.events("e")).toEqual([]);
    expect(() => store.insert(root, { kind: "enqueued" })).toThrow();
    expect(store.events("root")).toHaveLength(1);
  });

  it("keeps the inbox per owner and marks delivery once", () => {
    const store = open();
    store.addInbox({ id: "i1", ownerBotId: "chief", ownerThreadId: "chief-chat", assignmentId: "a", kind: "settled", createdAt: 1 });
    store.addInbox({ id: "i2", ownerThreadId: "chief-chat", assignmentId: "b", kind: "needs_input", createdAt: 2 });
    store.addInbox({ id: "i3", ownerRunId: "run-9", assignmentId: "c", kind: "settled", createdAt: 3 });
    expect(store.inbox({ threadId: "chief-chat" }).map(i => i.id)).toEqual(["i1", "i2"]);
    expect(store.inbox({ botId: "chief", threadId: "chief-chat" }).map(i => i.id)).toEqual(["i1"]);
    expect(store.inbox({ runId: "run-9" })).toEqual([{ id: "i3", ownerRunId: "run-9", assignmentId: "c", kind: "settled", createdAt: 3 }]);
    expect(store.inbox({})).toEqual([]);
    store.markDelivered(["i1"], 10);
    store.markDelivered(["i1"], 20);
    expect(store.inbox({ threadId: "chief-chat" }).map(i => i.deliveredAt)).toEqual([10, undefined]);
    expect(store.inbox({ threadId: "chief-chat" }, true).map(i => i.id)).toEqual(["i2"]);
    store.markDelivered([], 30);
  });

  it("prunes only whole trees that settled before the cutoff", () => {
    const store = open();
    const old = assignment("old", { status: "completed", outcome: "done", finishedAt: 100 });
    const live = assignment("live", { status: "completed", outcome: "done", finishedAt: 100 });
    const recent = assignment("recent", { status: "failed", outcome: "expired", finishedAt: 900 });
    store.insert(old, { kind: "enqueued" });
    store.insert(child("old1", old, { status: "cancelled", outcome: "stopped", finishedAt: 90 }), { kind: "enqueued" });
    store.insert(live, { kind: "enqueued" });
    store.insert(child("live1", live, { status: "running" }), { kind: "enqueued" });
    store.insert(recent, { kind: "enqueued" });
    store.addInbox({ id: "i-old", ownerThreadId: "chief-chat", assignmentId: "old1", kind: "settled", createdAt: 95 });
    store.addInbox({ id: "i-live", ownerThreadId: "chief-chat", assignmentId: "live", kind: "settled", createdAt: 95 });
    expect(store.prune(500)).toBe(2);
    expect(store.all().map(x => x.id).sort()).toEqual(["live", "live1", "recent"]);
    expect(store.events("old")).toEqual([]);
    expect(store.inbox({ threadId: "chief-chat" }).map(i => i.id)).toEqual(["i-live"]);
    expect(store.prune(500)).toBe(0);
  });

  it("refuses a row that no longer matches the record schema", () => {
    const store = open();
    store.insert(assignment("ok"), { kind: "enqueued" });
    const broken = { ...assignment("bad"), status: "sleeping" } as unknown as Assignment;
    store.insert(broken, { kind: "enqueued" });
    expect(() => store.get("bad")).toThrow(/record schema/);
    expect(store.get("ok")?.id).toBe("ok");
  });

  it("reads the live rows from their own index, never walking the ended ones, in a file an earlier build wrote too (#2765)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runtime-store-"));
    try {
      const path = join(dir, "runtime.db");
      const store = openRuntimeStore(path);
      store.insert(assignment("ended", { status: "completed", outcome: "done", finishedAt: 2_000 }), { kind: "enqueued" });
      store.insert(assignment("live", { createdAt: 3_000 }), { kind: "enqueued" });
      store.close();
      // A file from before the index: the next open adds it.
      const earlier = new DatabaseSync(path);
      earlier.exec("DROP INDEX assignments_live");
      earlier.close();
      const again = openRuntimeStore(path);
      expect(again.all({ nonTerminal: true }).map(x => x.id)).toEqual(["live"]);
      again.close();
      const probe = new DatabaseSync(path, { readOnly: true });
      const terminal = TERMINAL.map(s => `'${s}'`).join(", ");
      const plan = probe.prepare(`EXPLAIN QUERY PLAN SELECT id, json FROM assignments WHERE status NOT IN (${terminal}) ORDER BY created_at, rowid`).all() as Array<{ detail: string }>;
      probe.close();
      expect(plan.map(step => step.detail)).toEqual(["SCAN assignments USING INDEX assignments_live"]);
    } finally {
      await removeTempDir(dir);
    }
  });

  it("finds the ended rows still to report and those to prune through their own indexes, in a file an earlier build wrote too", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runtime-store-"));
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    try {
      const path = join(dir, "runtime.db");
      const ended = { status: "completed", outcome: "done", finishedAt: 2_000 } as const;
      const store = openRuntimeStore(path);
      for (const row of [
        assignment("late", { ...ended, createdAt: 3_000, result: '{"reportedAt":1}' }), assignment("early", ended), assignment("reported", { ...ended, reportedAt: 2_500 }),
        assignment("recent", { ...ended, finishedAt: 9_000, reportedAt: 9_500 }), assignment("live"),
      ]) store.insert(row, { kind: "enqueued" });
      store.close();
      // A file from before the indexes: the next open adds them.
      const without = new DatabaseSync(path);
      without.exec("DROP INDEX assignments_unreported; DROP INDEX assignments_finished");
      without.close();
      prepare.mockClear();
      const again = openRuntimeStore(path);
      const asked = prepare.mock.calls.map(([sql]) => sql);
      expect(again.unreportedTerminalIds()).toEqual(["early", "late"]);
      again.update({ ...again.get("late")!, reportedAt: 4_000 });
      expect(again.unreportedTerminalIds()).toEqual(["early"]);
      again.close();
      // An earlier build's write on a file that has them already.
      const earlier = new DatabaseSync(path);
      earlier.exec("UPDATE assignments SET json = json_set(json, '$.reportedAt', 5000) WHERE id = 'early'");
      const plan = (part: string) => (earlier.prepare(`EXPLAIN QUERY PLAN ${asked.find((sql) => sql.includes(part))!}`).all() as Array<{ detail: string }>)[0]!.detail;
      expect(plan("reportedAt")).toBe("SCAN assignments USING INDEX assignments_unreported");
      expect(plan("NOT EXISTS")).toBe("SEARCH r USING INDEX assignments_finished (finished_at<?)");
      earlier.close();
      const last = openRuntimeStore(path);
      expect(last.unreportedTerminalIds()).toEqual([]);
      expect(last.prune(5_000)).toBe(3);
      expect(last.all().map((row) => row.id).sort()).toEqual(["live", "recent"]);
      last.close();
    } finally {
      prepare.mockRestore();
      await removeTempDir(dir);
    }
  });

  it("opens a file that can take no index now, as on a full disk, and answers the same without", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runtime-store-"));
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const real = DatabaseSync.prototype.exec;
    const exec = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (/^CREATE INDEX IF NOT EXISTS assignments_(unreported|finished) /.test(sql)) throw new Error("database or disk is full");
      real.call(this, sql);
    });
    try {
      const store = openRuntimeStore(join(dir, "runtime.db"));
      expect(said.mock.calls.map(([line]) => line)).toEqual(["runtime.db: opened without an index:", "runtime.db: opened without an index:"]);
      const ended = { status: "completed", outcome: "done", finishedAt: 2_000 } as const;
      for (const row of [assignment("owed", ended), assignment("reported", { ...ended, reportedAt: 2_500 }), assignment("live")]) store.insert(row, { kind: "enqueued" });
      expect(store.unreportedTerminalIds()).toEqual(["owed"]);
      expect(store.prune(5_000)).toBe(2);
      expect(store.all().map((row) => row.id)).toEqual(["live"]);
      store.close();
    } finally {
      exec.mockRestore();
      said.mockRestore();
      await removeTempDir(dir);
    }
  });

  it("builds no index while the disk has little room, and answers the same without", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runtime-store-"));
    try {
      const path = join(dir, "runtime.db"), ended = { status: "completed", outcome: "done", finishedAt: 2_000 } as const;
      const indexes = () => {
        const db = new DatabaseSync(path);
        try { return db.prepare("SELECT name FROM sqlite_master WHERE name IN ('assignments_unreported', 'assignments_finished') ORDER BY name").all().map((row) => row.name); } finally { db.close(); }
      };
      const store = openRuntimeStore(path, { freeBytes: (folder) => folder === dir ? 20_000_000 : Number.POSITIVE_INFINITY });
      for (const row of [assignment("owed", ended), assignment("reported", { ...ended, reportedAt: 2_500 }), assignment("live")]) store.insert(row, { kind: "enqueued" });
      expect(store.unreportedTerminalIds()).toEqual(["owed"]);
      store.close();
      expect(indexes()).toEqual([]);
      const roomy = openRuntimeStore(path);
      expect(roomy.unreportedTerminalIds()).toEqual(["owed"]);
      roomy.close();
      expect(indexes()).toEqual(["assignments_finished", "assignments_unreported"]);
    } finally {
      await removeTempDir(dir);
    }
  });

  it("creates the file owner-only in WAL mode and reopens the same data", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runtime-store-"));
    try {
      const path = join(dir, "nested", "runtime.db");
      const store = openRuntimeStore(path);
      expect(store.path).toBe(path);
      store.insert(assignment("root"), { kind: "enqueued" });
      store.close();
      if (process.platform !== "win32") {
        expect(statSync(path).mode & 0o777).toBe(0o600);
        expect(statSync(join(dir, "nested")).mode & 0o777).toBe(0o700);
      }
      const probe = new DatabaseSync(path);
      expect((probe.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
      probe.close();
      const again = openRuntimeStore(path);
      expect(again.get("root")?.brief).toBe("Ship it");
      again.close();
    } finally {
      await removeTempDir(dir);
    }
  });
});

describe("runtime store: request marks", () => {
  it("round-trips approved and batchKey, and refuses the wrong types", () => {
    const store = open();
    const root = assignment("root", { status: "running" });
    store.insert(root, { kind: "enqueued", at: 1_000 });
    const marked = child("marked", root, { approved: true, batchKey: "batch-1" });
    store.insert(marked, { kind: "enqueued", at: 2_000 });
    expect(store.get("marked")).toEqual(marked);
    expect(store.get("marked")).toMatchObject({ approved: true, batchKey: "batch-1" });
    const plain = child("plain", root);
    store.insert(plain, { kind: "enqueued", at: 3_000 });
    expect("approved" in store.get("plain")!).toBe(false);
    expect("batchKey" in store.get("plain")!).toBe(false);
    store.insert(child("bad", root, { approved: "yes" as unknown as boolean }), { kind: "enqueued", at: 4_000 });
    expect(() => store.get("bad")).toThrow(/does not match the record schema/);
  });

  it("round-trips a question its requester decides and who answered it, and refuses an answerer it does not know", () => {
    const store = open();
    const root = assignment("root", { status: "running" });
    store.insert(root, { kind: "enqueued", at: 1_000 });
    const parked = child("parked", root, { status: "needs_input", question: "CSV or Excel?", decide: { default: "CSV" } });
    const open2 = child("open", root, { status: "needs_input", question: "Which format?", decide: {} });
    const relayed = child("relayed", root, { answer: "Excel", answeredBy: { kind: "bot", botId: "chief" } });
    const defaulted = child("defaulted", root, { answer: "CSV", answeredBy: { kind: "default" } });
    for (const row of [parked, open2, relayed, defaulted]) store.insert(row, { kind: "enqueued", at: 2_000 });
    for (const row of [parked, open2, relayed, defaulted]) expect(store.get(row.id)).toEqual(row);
    store.insert(child("bad", root, { answeredBy: { kind: "someone" } as unknown as Assignment["answeredBy"] }), { kind: "enqueued", at: 3_000 });
    expect(() => store.get("bad")).toThrow(/does not match the record schema/);
  });
});

describe("runtime store: a root's cards and continuation", () => {
  it("round-trips cards and continuation whole, omits them when unset, and refuses the wrong shapes", () => {
    const store = open();
    const parked = assignment("parked", { status: "needs_input", question: "Connect GitHub", cards: ["msg-1", "msg-2"] });
    store.insert(parked, { kind: "parked", at: 1_000 });
    expect(store.get("parked")).toEqual(parked);
    expect(store.get("parked")?.cards).toEqual(["msg-1", "msg-2"]);
    const continued = assignment("continued", { continuation: { note: "The step cap was reached.", handoffPath: "/handoffs/1.md", count: 2 } });
    store.insert(continued, { kind: "continued", at: 2_000 });
    expect(store.get("continued")).toEqual(continued);
    const bare = assignment("bare", { continuation: { note: "A seat was not free.", count: 1 } });
    store.insert(bare, { kind: "continued", at: 3_000 });
    expect(store.get("bare")?.continuation).toEqual({ note: "A seat was not free.", count: 1 });
    expect("handoffPath" in store.get("bare")!.continuation!).toBe(false);
    const plain = assignment("plain");
    store.insert(plain, { kind: "enqueued", at: 4_000 });
    expect("cards" in store.get("plain")!).toBe(false);
    expect("continuation" in store.get("plain")!).toBe(false);
    delete parked.cards;
    store.update(parked);
    expect("cards" in store.get("parked")!).toBe(false);
    store.insert(assignment("bad-cards", { cards: "msg-1" as unknown as string[] }), { kind: "enqueued", at: 5_000 });
    expect(() => store.get("bad-cards")).toThrow(/does not match the record schema/);
    store.insert(assignment("bad-count", { continuation: { note: "x", count: -1 } }), { kind: "enqueued", at: 6_000 });
    expect(() => store.get("bad-count")).toThrow(/does not match the record schema/);
  });
});

describe("runtime store: evidence fields and the loop guard", () => {
  it("round-trips okToolCalls, errors and outward on the evidence, and the guard record, and refuses the wrong shapes", () => {
    const store = open();
    const evidence = { commands: 1, toolCalls: 4, okToolCalls: 3, errors: ["ENOENT config.json"], outward: ["GMAIL_SEND_EMAIL", "git push"] };
    const seen = assignment("seen", { status: "queued", evidence, guard: { stale: 1, errors: ["ENOENT config.json"] },
      continuation: { note: "Cap.", count: 1 } });
    store.insert(seen, { kind: "enqueued", at: 1_000 });
    expect(store.get("seen")?.evidence).toEqual(evidence);
    expect(store.get("seen")?.guard).toEqual({ stale: 1, errors: ["ENOENT config.json"] });
    const plain = assignment("plain", { evidence: { toolCalls: 1 } });
    store.insert(plain, { kind: "enqueued", at: 2_000 });
    expect("guard" in store.get("plain")!).toBe(false);
    for (const absent of ["okToolCalls", "errors", "outward"]) expect(absent in store.get("plain")!.evidence!).toBe(false);
    store.insert(assignment("bad-guard", { guard: { stale: -1, errors: [] } }), { kind: "enqueued", at: 3_000 });
    expect(() => store.get("bad-guard")).toThrow(/does not match the record schema/);
    store.insert(assignment("bad-outward", { evidence: { outward: "git push" as unknown as string[] } }), { kind: "enqueued", at: 4_000 });
    expect(() => store.get("bad-outward")).toThrow(/does not match the record schema/);
  });
});

describe("runtime store: a repeated question", () => {
  it("TEST-14: round-trips the count, loads a row without it, and refuses the wrong shapes", () => {
    const store = open();
    const counted = assignment("counted", { asks: { question: "CSV or Excel?\nDefault: CSV", count: 2 } });
    store.insert(counted, { kind: "enqueued", at: 1_000 });
    expect(store.get("counted")).toEqual(counted);
    const earlier = assignment("earlier", { status: "needs_input", question: "CSV or Excel?", decide: {} });
    store.insert(earlier, { kind: "enqueued", at: 2_000 });
    expect(store.get("earlier")).toEqual(earlier);
    expect("asks" in store.get("earlier")!).toBe(false);
    const wrong: Array<[string, unknown]> = [["zero", { question: "x", count: 0 }], ["negative", { question: "x", count: -1 }],
      ["fraction", { question: "x", count: 1.5 }], ["text", { question: "x", count: "2" }], ["wordless", { count: 1 }], ["bare", "x"]];
    for (const [id, asks] of wrong) {
      store.insert(assignment(id, { asks: asks as Assignment["asks"] }), { kind: "enqueued", at: 3_000 });
      expect(() => store.get(id), id).toThrow(/does not match the record schema/);
    }
  });
});
