import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";

import type { WireTask } from "../../shared/wire.ts";
import { createThreadPageRoutes } from "./thread-pages.ts";
import { PASS } from "./table.ts";
import { pageBotTasks, SETTLED_AFTER_MS } from "../thread-paging.ts";
import type { BotRecord, TaskRecord } from "../store.ts";

const NOW = 1_750_000_000_000;
const OLD = NOW - SETTLED_AFTER_MS - 10_000;
const RECENT = NOW - 5_000;

function makeTask(id: string, extra: Partial<TaskRecord> = {}): TaskRecord {
  return {
    threadId: id,
    title: `Thread ${id}`,
    createdAt: RECENT,
    modelSelection: { instanceId: "claude", model: "sonnet" },
    ...extra,
  } as TaskRecord;
}

function makeHarness(tasks: TaskRecord[], hidden = new Set<string>()) {
  const bot: BotRecord = {
    id: "b1",
    name: "Nova",
    threadId: tasks[0]?.threadId ?? "t-open",
    modelSelection: { instanceId: "claude", model: "sonnet" },
    tasks,
  } as BotRecord;

  const handler = createThreadPageRoutes({
    store: {
      bot: (id) => (id === bot.id ? bot : null),
      tasks: (id) => (id === bot.id ? tasks : []),
      taskByThread: (id, tid) => (id === bot.id ? tasks.find((t) => t.threadId === tid) : undefined),
    },
    visibleFor: () => ({
      everything: hidden.size === 0,
      member: hidden.size > 0,
      bot: (id: string) => id === bot.id,
      thread: (tid: string) => !hidden.has(tid),
    }) as never,
    wireTask: (task) => ({ threadId: task.threadId, title: task.title, createdAt: task.createdAt, lastThreadOrderAt: task.lastThreadOrderAt, archivedAt: task.archivedAt, pinned: task.pinned, unread: task.unread } as WireTask),
    now: () => NOW,
  });

  const get = async (rawPath: string) => {
    let status = 0;
    let body: unknown;
    const url = new URL(`http://127.0.0.1${rawPath}`);
    const res = await handler({
      req: {} as IncomingMessage,
      res: {} as ServerResponse,
      url,
      path: url.pathname,
      method: "GET",
      auth: { kind: "loopback", scopes: ["admin", "client"] } as never,
      json: (_r, s, b) => { status = s; body = b; },
      readBody: async () => ({}),
    });
    return { passed: res === PASS, status, body };
  };

  return { get };
}

describe("PR 18: paged thread lists, search, unread, and fetch-by-id", () => {
  it("pageBotTasks keeps all open/pinned threads, the active thread, and the newest 25 settled threads", () => {
    const open = [makeTask("open-1"), makeTask("open-pin", { createdAt: OLD, pinned: true })];
    const settled = Array.from({ length: 30 }, (_, i) => makeTask(`s-${i}`, { createdAt: OLD - i * 1_000 }));
    const archived = [makeTask("arch-1", { archivedAt: RECENT })];
    const paged = pageBotTasks([...open, ...settled, ...archived], "s-29", NOW);

    expect(paged.threadCounts).toEqual({ open: 2, settled: 30, archived: 1, settledMore: 5 });
    const ids = paged.tasks.map((t) => t.threadId);
    expect(ids).toContain("open-1");
    expect(ids).toContain("open-pin");
    // Newest 25 settled (s-0 .. s-24) plus active thread s-29.
    expect(ids).toContain("s-0");
    expect(ids).toContain("s-24");
    expect(ids).not.toContain("s-25");
    expect(ids).toContain("s-29");
    expect(ids).not.toContain("arch-1");
  });

  it("pages settled threads across multiple cursor pages with no duplicates or gaps (including order_at ties)", async () => {
    const tasks = [
      makeTask("open-1", { createdAt: RECENT }),
      makeTask("s-1", { createdAt: OLD }),
      makeTask("s-2", { createdAt: OLD }), // same orderAt as s-1, broken by seq
      makeTask("s-3", { createdAt: OLD - 10_000 }),
      makeTask("s-4", { createdAt: OLD - 20_000 }),
      makeTask("s-5", { createdAt: OLD - 30_000 }),
    ];
    const { get } = makeHarness(tasks);
    const seen: string[] = [];
    let before: string | null = null;
    for (;;) {
      const q = before ? `/api/bots/b1/threads?state=settled&limit=2&before=${encodeURIComponent(before)}` : "/api/bots/b1/threads?state=settled&limit=2";
      const res = await get(q);
      expect(res.status).toBe(200);
      const data = res.body as { threads: WireTask[]; nextBefore: string | null; hasMore: boolean; total: number };
      expect(data.total).toBe(5);
      seen.push(...data.threads.map((t) => t.threadId));
      if (!data.hasMore) break;
      before = data.nextBefore;
      expect(before).not.toBeNull();
    }
    expect(seen).toEqual(["s-1", "s-2", "s-3", "s-4", "s-5"]);
  });

  it("supports archived paging, server-side title search, unread totals, and fetch-by-id with visibility", async () => {
    const tasks = [
      makeTask("open-1", { title: "Invoice Q4", unread: true }),
      makeTask("s-1", { title: "Old Invoice Q1", createdAt: OLD, unread: true }),
      makeTask("arch-1", { title: "Archived Invoice", archivedAt: RECENT, unread: true }),
      makeTask("hidden-1", { title: "Secret Invoice", unread: true }),
      makeTask("soft-del", { title: "Removed", deletedAt: RECENT } as Partial<TaskRecord>),
    ];
    const { get } = makeHarness(tasks, new Set(["hidden-1"]));

    // Archived page.
    const arch = await get("/api/bots/b1/threads?state=archived");
    expect(arch.status).toBe(200);
    expect((arch.body as { threads: WireTask[] }).threads.map((t) => t.threadId)).toEqual(["arch-1"]);

    // Title search across visible non-deleted threads.
    const search = await get("/api/bots/b1/threads?q=invoice");
    expect(search.status).toBe(200);
    expect((search.body as { threads: WireTask[] }).threads.map((t) => t.threadId)).toEqual(["open-1", "arch-1", "s-1"]);

    // Unread totals exclude archived, deleted, and hidden threads.
    const unread = await get("/api/bots/b1/threads/unread");
    expect(unread.status).toBe(200);
    expect(unread.body).toEqual({ total: 2, threadIds: ["open-1", "s-1"] });

    // Fetch-by-id: live, hidden (404), soft-deleted (410), missing (404).
    expect((await get("/api/bots/b1/threads/open-1")).status).toBe(200);
    expect((await get("/api/bots/b1/threads/hidden-1")).status).toBe(404);
    expect((await get("/api/bots/b1/threads/soft-del")).status).toBe(410);
    expect((await get("/api/bots/b1/threads/nope")).status).toBe(404);
  });
});
