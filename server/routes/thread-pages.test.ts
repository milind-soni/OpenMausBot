import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";

import { SETTLED_AFTER_MS, type WireBot, type WireTask } from "../../shared/wire.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import type { BotRecord, TaskRecord } from "../store.ts";
import { PASS } from "./table.ts";
import { createThreadPageRoutes, narrowedBot } from "./thread-pages.ts";

const NOW = 1_750_000_000_000;
const OLD = NOW - SETTLED_AFTER_MS - 10_000;
const task = (threadId: string, extra: Partial<WireTask> = {}) => ({ threadId, title: `Thread ${threadId}`, createdAt: NOW - 5_000, ...extra }) as WireTask;

/** A viewer who reads everything, or one from whom `hidden` conversations are kept. */
function viewer(hidden: ReadonlySet<string> = new Set()): VisibleSet {
  return {
    everything: hidden.size === 0, member: false, filtersThreads: hidden.size > 0,
    bot: (id: string) => id === "b1",
    thread: (threadId: string) => !hidden.has(threadId),
    hides: (threadId: string) => hidden.has(threadId),
    ownTask: <T,>(wired: T) => wired,
    level: () => "edit", departmentShared: () => false, departmentPlusPeople: () => false,
  } as unknown as VisibleSet;
}

function harness(tasks: WireTask[], options: { hidden?: ReadonlySet<string>; deleted?: Record<string, number>; guards?: { waiting?: Set<string> }; wired?: string[][] } = {}) {
  const bot = { id: "b1", name: "Nova", threadId: tasks[0]?.threadId } as unknown as BotRecord;
  const handler = createThreadPageRoutes({
    store: { bot: (id) => (id === bot.id ? bot : null), taskByThread: (_botId, threadId) => tasks.find((task) => task.threadId === threadId) as TaskRecord | undefined },
    visibleFor: () => viewer(options.hidden),
    wireBot: (asked) => {
      const wired = asked.tasks?.map((task) => tasks.find((one) => one.threadId === task.threadId)!) ?? tasks;
      options.wired?.push(wired.map((task) => task.threadId));
      return { id: "b1", name: "Nova", threadId: tasks[0]?.threadId, tasks: wired } as unknown as WireBot;
    },
    guardsFor: () => options.guards ?? {},
    deletedAt: (botId, threadId) => (botId === "b1" ? options.deleted?.[threadId] : undefined),
    now: () => NOW,
  });
  return async (rawPath: string, method = "GET") => {
    let status = 0;
    let body: any;
    const url = new URL(`http://127.0.0.1${rawPath}`);
    const result = await handler({
      req: {} as IncomingMessage, res: {} as ServerResponse, url, path: url.pathname, method,
      auth: { kind: "loopback", scopes: ["admin", "client"] } as never,
      json: (_res: unknown, code: number, sent: unknown) => { status = code; body = sent; },
      readBody: async () => ({}),
    } as never);
    return { status, body, passed: result === PASS };
  };
}

describe("thread page routes", () => {
  const tasks = [
    task("open"), task("pinned-old", { pinned: true, createdAt: OLD }), task("settled-1", { createdAt: OLD }), task("settled-2", { createdAt: OLD - 1 }),
    task("closed", { closedBy: { botId: "b1", name: "Nova", at: NOW } }), task("archived", { archivedAt: NOW }), task("unread", { unread: true }),
    task("run", { routineRunId: "r1", unread: true }), task("waiting-old", { createdAt: OLD }),
  ];

  it("lists each state, with the guards applied", async () => {
    const get = harness(tasks, { guards: { waiting: new Set(["waiting-old"]) } });
    expect((await get("/api/bots/b1/threads?state=open")).body.threads.map((t: WireTask) => t.threadId)).toEqual(["pinned-old", "open", "unread", "waiting-old"]);
    const settled = (await get("/api/bots/b1/threads")).body;
    expect(settled.threads.map((t: WireTask) => t.threadId)).toEqual(["closed", "settled-1", "settled-2"]);
    expect([settled.total, settled.hasMore, settled.nextBefore]).toEqual([3, false, null]);
    expect((await get("/api/bots/b1/threads?state=archived")).body.threads.map((t: WireTask) => t.threadId)).toEqual(["archived"]);
  });

  it("pages with the cursor it gave", async () => {
    const get = harness(tasks);
    const first = (await get("/api/bots/b1/threads?limit=2")).body;
    expect(first.threads.map((t: WireTask) => t.threadId)).toEqual(["closed", "settled-1"]);
    expect(first.nextBefore).toBe(`0,${OLD},settled-1`);
    const second = (await get(`/api/bots/b1/threads?limit=2&before=${encodeURIComponent(first.nextBefore)}`)).body;
    expect(second.threads.map((t: WireTask) => t.threadId)).toEqual(["waiting-old", "settled-2"]);
    expect([second.hasMore, second.total]).toEqual([false, 4]);
  });

  it("searches titles, counts unread and fetches one, a run conversation too", async () => {
    const get = harness(tasks);
    expect((await get("/api/bots/b1/threads?q=SETTLED")).body.threads.map((t: WireTask) => t.threadId)).toEqual(["settled-1", "settled-2"]);
    expect((await get("/api/bots/b1/threads?q=run")).body.threads).toEqual([]);
    expect((await get("/api/bots/b1/threads/unread")).body).toEqual({ total: 1, threadIds: ["unread"] });
    expect((await get("/api/bots/b1/threads/run")).body.thread.threadId).toBe("run");
    expect((await get("/api/bots/b1/threads/open")).body.thread).toEqual(tasks[0]);
  });

  it("fetches a run without building the bot's other conversations, and only for who may read it", async () => {
    const wired: string[][] = [];
    expect((await harness(tasks, { wired })("/api/bots/b1/threads/run")).body.thread).toEqual(tasks.find((t) => t.threadId === "run"));
    expect(wired).toEqual([["run"]]);
    expect(await harness(tasks, { hidden: new Set(["run"]), deleted: { run: 5 } })("/api/bots/b1/threads/run")).toMatchObject({ status: 404, body: { error: "no such thread" } });
  });

  it("serves only what the viewer's snapshot holds", async () => {
    const hidden = new Set(["unread", "settled-1"]);
    const get = harness(tasks, { hidden });
    expect(narrowedBot({ id: "b1", tasks } as unknown as WireBot, viewer(hidden)).tasks.map((t) => t.threadId)).not.toContain("unread");
    expect((await get("/api/bots/b1/threads/unread")).body).toEqual({ total: 0, threadIds: [] });
    expect((await get("/api/bots/b1/threads?q=settled")).body.threads.map((t: WireTask) => t.threadId)).toEqual(["settled-2"]);
    expect((await get("/api/bots/b1/threads/settled-1")).status).toBe(404);
    expect((await get("/api/bots/b1/threads/settled-2")).status).toBe(200);
  });

  it("says deleted only of a conversation it saw go and this viewer could read; a live one is never deleted", async () => {
    const deleted = { gone: 77, "someone-elses": 78, open: 79 };
    const get = harness(tasks, { hidden: new Set(["someone-elses"]), deleted });
    expect(await get("/api/bots/b1/threads/gone")).toMatchObject({ status: 410, body: { status: "deleted", threadId: "gone", deletedAt: 77 } });
    expect(await get("/api/bots/b1/threads/someone-elses")).toMatchObject({ status: 404, body: { error: "no such thread" } });
    expect(await get("/api/bots/b1/threads/never-was")).toMatchObject({ status: 404, body: { error: "no such thread" } });
    expect((await get("/api/bots/b1/threads/open")).status).toBe(200);
  });

  it("refuses what it cannot read, and passes what is not its own", async () => {
    const get = harness(tasks);
    for (const query of ["state=deleted", "state=runs", "limit=0", "limit=abc", "limit=1.5", "before=abc", "before=123,4", "before=1,2,3,4", "before=2,5,x"]) {
      expect((await get(`/api/bots/b1/threads?${query}`)).status, query).toBe(400);
    }
    expect((await get("/api/bots/b1/threads?limit=100000")).status).toBe(200);
    expect((await get("/api/bots/nope/threads")).status).toBe(404);
    expect((await get("/api/bots/nope/threads/unread")).status).toBe(404);
    expect((await get("/api/bots/b1/threads", "POST")).passed).toBe(true);
    expect((await get("/api/bots/b1/tasks")).passed).toBe(true);
  });
});
