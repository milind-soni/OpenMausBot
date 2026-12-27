import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createCoordinator, type Coordinator, type CoordinatorHost } from "./coordinator.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const host: CoordinatorHost = {
  validate: () => undefined, busy: () => true, run: async () => ({ ok: true, text: "" }), report() {}, changed() {}, park() {},
  names: () => ({ requester: "person", assignee: "bot", person: "person" }), levelOf: () => ({ level: "ask" }), chiefOf: () => false,
};

describe("the reads a finished turn makes", () => {
  let dir: string | undefined;
  let coordinator: Coordinator | undefined;
  afterEach(() => {
    vi.restoreAllMocks();
    coordinator?.close();
    if (dir) removeTempDir(dir);
    dir = coordinator = undefined;
  });

  function seeded(): Coordinator {
    dir = mkdtempSync(join(tmpdir(), "omb-coordinator-reads-"));
    let now = 1_000;
    coordinator = createCoordinator({ dataDir: dir, host, now: () => now, log: () => {} });
    for (let turn = 0; turn < 6; turn++) for (const bot of ["a", "b", "c"]) {
      now += 10;
      coordinator.beginTurn({ id: `${bot}-${turn}`, address: { botId: bot, threadId: `thread-${bot}` }, brief: "asked", level: "ask" });
      if (turn < 5) coordinator.endTurn(`${bot}-${turn}`, { ok: true, text: "done" });
    }
    coordinator.enqueue({ botId: "a", threadId: "thread-a" }, "a-5", undefined, { botId: "b", threadId: "thread-b" }, "Pull the numbers");
    return coordinator;
  }

  /** Every SELECT on assignments made while `read` runs, with how many rows each returned. */
  function watching<T>(read: () => T): { result: T; reads: Array<{ sql: string; rows: number }> } {
    const reads: Array<{ sql: string; rows: number }> = [];
    const all = StatementSync.prototype.all, get = StatementSync.prototype.get;
    const record = (statement: StatementSync, rows: number) => {
      if (/FROM assignments\b/.test(statement.sourceSQL)) reads.push({ sql: statement.sourceSQL, rows });
    };
    vi.spyOn(StatementSync.prototype, "all").mockImplementation(function (this: StatementSync, ...args) {
      const rows = all.apply(this, args);
      record(this, rows.length);
      return rows;
    });
    vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (this: StatementSync, ...args) {
      const row = get.apply(this, args);
      record(this, row ? 1 : 0);
      return row;
    });
    try { return { result: read(), reads }; }
    finally { vi.restoreAllMocks(); }
  }

  it("finds a request's newest root by id, without reading the table", () => {
    const c = seeded();
    const { result, reads } = watching(() => c.newestRoot("thread-a", new Set(["a-1", "a-4", "b-4", "gone"])));
    expect(result?.id).toBe("a-4");
    expect(reads.length).toBeGreaterThan(0);
    for (const read of reads) {
      expect(read.sql).toMatch(/WHERE id = \?/);
      expect(read.rows).toBeLessThanOrEqual(1);
    }
    expect(c.newestRoot("thread-a", new Set(["b-4"]))).toBeUndefined();
    expect(c.newestRoot("thread-a", [])).toBeUndefined();
  });

  it("agrees with a read of every row", () => {
    const c = seeded();
    for (const [threadId, ids] of [["thread-a", ["a-0", "a-5", "c-5"]], ["thread-b", ["b-2"]], ["thread-c", ["a-1"]]] as const) {
      const wanted = new Set<string>(ids);
      const full = c.all().filter(node => !node.parentId && node.threadId === threadId && wanted.has(node.id)).sort((a, b) => a.createdAt - b.createdAt).at(-1);
      expect(c.newestRoot(threadId, wanted)).toEqual(full);
      expect(c.inThread(threadId)).toEqual(c.all().filter(node => node.threadId === threadId));
      expect(c.inThread(threadId, { open: true })).toEqual(c.all().filter(node => node.threadId === threadId && !["completed", "failed", "cancelled"].includes(node.status)));
    }
  });

  it("reads one thread's rows through the thread index", () => {
    const c = seeded();
    const open = watching(() => c.inThread("thread-b", { open: true }));
    expect(open.result.map(node => node.id).sort()).toEqual([open.result.find(node => node.parentId)!.id, "b-5"].sort());
    const since = watching(() => c.inThread("thread-b", { since: 0 }));
    expect(since.result).toHaveLength(7);
    const lists = [...open.reads, ...since.reads].filter(read => !/WHERE id = \?/.test(read.sql));
    expect(lists).toHaveLength(2);
    const db = new DatabaseSync(join(dir!, "runtime.db"), { readOnly: true });
    try {
      for (const read of lists) {
        expect(read.sql).toMatch(/WHERE .*assignee_thread_id = \?/);
        expect(read.rows).toBeLessThanOrEqual(7);
        const plan = db.prepare(`EXPLAIN QUERY PLAN ${read.sql}`).all(...Array.from({ length: (read.sql.match(/\?/g) ?? []).length }, () => "x"))
          .map(step => String(step.detail)).join("; ");
        expect(plan).toMatch(/USING INDEX assignments_(assignee_thread|live)/);
        expect(plan).not.toMatch(/SCAN assignments(?! USING)/);
      }
    } finally { db.close(); }
  });

  it("tells for thousands of past runs whether their work goes on with one read of the open rows, until something is written", () => {
    const c = seeded();
    const ask = () => watching(() => Array.from({ length: 2_000 }, (_, run) => c.workPending(`run-${run}`)).filter(Boolean));
    const { result, reads } = ask();
    expect(result).toEqual([]);
    // The open rows, and what each of the three running turns handed out.
    expect(reads.length).toBeLessThanOrEqual(4);
    expect(["thread-a", "thread-b", "thread-c"].filter((threadId) => c.workPending(threadId))).toEqual(["thread-a"]);
    expect(ask().reads).toEqual([]);
    c.beginTurn({ id: "c-6", address: { botId: "c", threadId: "thread-c" }, brief: "asked", level: "ask" });
    c.enqueue({ botId: "c", threadId: "thread-c" }, "c-6", undefined, { botId: "b", threadId: "thread-b" }, "Check it");
    expect(["thread-a", "thread-b", "thread-c"].filter((threadId) => c.workPending(threadId))).toEqual(["thread-a", "thread-c"]);
  });

  it("an engine event reads its own conversation's open work, not other bots' or its own ended turns", () => {
    const c = seeded();
    const { reads } = watching(() => c.progress("thread-a"));
    const lists = reads.filter(read => !/WHERE id = \?/.test(read.sql));
    expect(lists.map(read => read.rows)).toEqual([1]);
    const db = new DatabaseSync(join(dir!, "runtime.db"), { readOnly: true });
    try {
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${lists[0]!.sql}`).all("thread-a").map(step => step.detail);
      expect(plan).toEqual(["SCAN assignments USING INDEX assignments_live"]);
    } finally { db.close(); }
    expect(watching(() => c.progress("nobody")).reads.map(read => read.rows)).toEqual([0]);
  });

  it("an engine event marks the running work of its conversation, and that work's request, as active", async () => {
    let now = 1_000;
    const c = coordinator = createCoordinator({ dataDir: ":memory:", now: () => now, log: () => {},
      host: { ...host, busy: () => false, run: (_node, _resumed, signal) => new Promise(resolve =>
        signal.addEventListener("abort", () => resolve({ ok: false, text: "stopped" }), { once: true })) } });
    const a = { botId: "a", threadId: "thread-a" }, b = { botId: "b", threadId: "thread-b" }, nested = { botId: "c", threadId: "thread-c" };
    const lead = { botId: "a", threadId: "room", groupId: "g" }, member = { botId: "b", threadId: "room", groupId: "g" };
    const started = async () => { c.tick(); await new Promise<void>(resolve => setImmediate(resolve)); };
    c.beginTurn({ id: "chat", address: a, brief: "asked", level: "ask" });
    const delegated = c.enqueue(a, "chat", undefined, b, "Pull the numbers").node.id;
    await started();
    const deeper = c.enqueue(b, "chat", delegated, nested, "Check one number").node.id;
    c.beginTurn({ id: "room-turn", address: lead, brief: "asked", level: "ask" });
    const inRoom = c.enqueue(lead, "room-turn", undefined, member, "Draft it").node.id;
    c.endTurn("room-turn", { ok: true, text: "" });
    c.beginTurn({ id: "elsewhere", address: { botId: "b", threadId: "thread-b2" }, brief: "asked", level: "ask" });
    await started();
    expect(c.all().filter(node => node.status === "running").map(node => node.id).sort()).toEqual([delegated, deeper, inRoom].sort());

    const marked = (threadId: string) => {
      now += 60_000;
      c.progress(threadId);
      return c.all().filter(node => node.lastProgressAt === now).map(node => node.id).sort();
    };
    expect(marked("thread-a")).toEqual(["chat"]);
    expect(marked("thread-b")).toEqual(["chat", delegated].sort());
    expect(marked("thread-c")).toEqual(["chat", deeper].sort());
    expect(marked("room")).toEqual(["room-turn", inRoom].sort());
    expect(marked("thread-b2")).toEqual(["elsewhere"]);
    expect(marked("nobody")).toEqual([]);
  });

  it("no server code reads every assignment through the coordinator", () => {
    const root = new URL("./", import.meta.url);
    const offenders = (readdirSync(root, { recursive: true }) as string[])
      .filter(file => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.split(/[\\/]/).includes("testing"))
      .filter(file => /\bcoordinator\.all\(\)/.test(readFileSync(new URL(file.replaceAll("\\", "/"), root), "utf8")));
    expect(offenders).toEqual([]);
  });
});
