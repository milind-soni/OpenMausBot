import { describe, expect, it, vi } from "vitest";

import type { CoordinatorHost, HandoffView } from "../coordinator.ts";
import { RuntimeCoordinator } from "../runtime-coordinator.ts";
import * as runtimeStores from "../runtime/store.ts";
import type { Assignment } from "../runtime/types.ts";
import type { BotRecord, TaskRecord } from "../store.ts";
import { createInternalThreadRoutes } from "./internal-threads.ts";

const lead = { id: "bot-lead", name: "Lead", section: "Work" } as BotRecord;
const ops = { id: "bot-ops", name: "Ops", section: "Work" } as BotRecord;
const task = (threadId: string, title: string, openedBy?: unknown) => ({ threadId, title, createdAt: 1, openedBy }) as TaskRecord;
const handoff = { id: "h-42", rootId: "h-1", parentId: "h-1", threadId: "t-ops-new", botId: "bot-ops", status: "queued" } as HandoffView;
const tasks: Record<string, TaskRecord[]> = {
  "bot-lead": [task("t-lead", "Lead main")],
  "bot-ops": [
    task("t-ops-busy", "Weekly report"),
    task("t-ops-new", "Export CSV", { botId: "bot-lead", name: "Lead", at: 5 }),
    { ...task("t-ops-closed", "Closed question"), activity: "waiting-on-you", closedBy: { botId: ops.id, name: ops.name, at: 2 } },
    { ...task("t-ops-open", "Open question"), activity: "waiting-on-you" },
  ],
};

async function listThreads(from: BotRecord) {
  const route = createInternalThreadRoutes({
    store: { bot: (id: string) => [lead, ops].find((bot) => bot.id === id), bots: [lead, ops], tasks: (id: string) => tasks[id] ?? [] } as never,
    coordinator: { requestedFrom: () => [], awaitingAnswer: () => false, activeDirect: () => false, releaseParkedIn: () => {},
      threadActivity: () => ({ awaitingAnswer: new Set(), activeDirect: new Set(["t-ops-new"]), queued: new Map([["t-ops-new", new Map([[ops.id, handoff]])]]) }) },
    roomFeedsBot: () => true,
    from, fromThreadId: "t-own", ownsThread: () => true, shown: () => true, mainThreadTasks: () => [],
    threadBusy: (_bot, threadId) => threadId === "t-ops-busy", queuedThreadPosition: () => null,
    queuedReason: (node, showTitle) => `${node.id} waits${showTitle ? " (titles)" : ""}`,
    readBody: async () => ({}),
  });
  let body: { threads: Array<Record<string, unknown>> } | undefined;
  await route({ res: {}, url: new URL("http://x/api/internal/threads"), path: "/api/internal/threads", method: "GET", json: (_res: unknown, _status: number, value: never) => { body = value; } } as never);
  return body!.threads;
}

describe("list_threads on a queued handoff", () => {
  it("tells the sender why it waits and which handoff it is, without the receiver's thread titles", async () => {
    const row = (await listThreads(lead)).find((thread) => thread.threadId === "t-ops-new");
    expect(row).toMatchObject({ state: "queued", waiting: "h-42 waits", delegationId: "h-42", own: false });
  });

  it("lets the receiver name its own busy threads, and adds nothing to a thread that is not queued", async () => {
    const rows = await listThreads(ops);
    expect(rows.find((thread) => thread.threadId === "t-ops-new")).toMatchObject({ state: "queued", waiting: "h-42 waits (titles)", delegationId: "h-42", own: true });
    const running = rows.find((thread) => thread.threadId === "t-ops-busy");
    expect(running).toMatchObject({ state: "running" });
    expect(running).not.toHaveProperty("waiting");
  });

  it("reports a closed thread as closed even when its activity still says it waits on the person", async () => {
    const rows = await listThreads(ops);
    expect(rows.find((thread) => thread.threadId === "t-ops-closed")).toMatchObject({ state: "closed" });
    expect(rows.find((thread) => thread.threadId === "t-ops-open")).toMatchObject({ state: "waiting-on-you" });
  });
});

describe("a conversation made ahead of a blank chat's first message", () => {
  const ahead = { ...task("t-ahead", "New chat"), projectId: "p-1" } as TaskRecord;
  const filed = { ...task("t-filed", "Filed"), projectId: "p-1" } as TaskRecord;
  const call = async (method: string, path: string, body: unknown = {}) => {
    const route = createInternalThreadRoutes({
      store: { groupByThread: () => undefined, bot: (id: string) => (id === lead.id ? { ...lead, projects: [{ id: "p-1", name: "Work" }] } : undefined), bots: [lead], tasks: (id: string) => (id === lead.id ? [ahead, filed] : []),
        taskByThread: (_bot: string, threadId: string) => [ahead, filed].find((one) => one.threadId === threadId), patchBot: () => null } as never,
      coordinator: { requestedFrom: () => [], awaitingAnswer: () => false, activeDirect: () => false, releaseParkedIn: () => {},
        threadActivity: () => ({ awaitingAnswer: new Set(), activeDirect: new Set(), queued: new Map() }) },
    roomFeedsBot: () => true,
      from: lead, fromThreadId: "t-own", ownsThread: () => true, shown: () => true, shownIn: () => () => true, prepared: (threadId) => threadId === "t-ahead",
      mainThreadTasks: () => [ahead, filed], threadBusy: () => false, queuedThreadPosition: () => null, queuedReason: () => "", readBody: async () => body,
    });
    let answer: { status: number; body: any } | undefined;
    await route({ res: {}, url: new URL(`http://x${path}`), path, method, json: (_res: unknown, status: number, value: never) => { answer = { status, body: value }; } } as never);
    return answer!;
  };

  it("is not in the bot's list_threads", async () => {
    const listed = await call("GET", "/api/internal/threads");
    expect(listed.body.threads.map((row: { threadId: string }) => row.threadId)).toEqual(["t-filed"]);
    expect(listed.body.total).toBe(1);
  });

  it("is not in its folders, and cannot be its main thread or be moved", async () => {
    expect((await call("GET", "/api/internal/folders")).body.folders[0].threads).toEqual([{ threadId: "t-filed", title: "Filed" }]);
    expect((await call("POST", "/api/internal/main-thread", { mainThreadId: "t-ahead" })).status).toBe(404);
    expect((await call("POST", "/api/internal/folders/move", { moveThreadId: "t-ahead", folder: "" })).status).toBe(404);
    expect((await call("POST", "/api/internal/threads/t-ahead/close")).status).toBe(404);
  });
});

describe("list_threads past the first 100", () => {
  async function page(query: string, busy: (threadId: string) => boolean = () => false) {
    const many = Array.from({ length: 130 }, (_, index) => ({ ...task(`t-${index}`, `Event ${index}`), createdAt: index }));
    const route = createInternalThreadRoutes({
      store: { bot: () => undefined, bots: [lead], tasks: (id: string) => id === lead.id ? many : [] } as never,
      coordinator: { requestedFrom: () => [], awaitingAnswer: () => false, activeDirect: () => false, releaseParkedIn: () => {},
        threadActivity: () => ({ awaitingAnswer: new Set(), activeDirect: new Set(), queued: new Map() }) },
    roomFeedsBot: () => true,
      from: lead, fromThreadId: "t-own", ownsThread: () => true, shown: () => true, mainThreadTasks: () => [],
      threadBusy: (_botId, threadId) => busy(threadId), queuedThreadPosition: () => null, queuedReason: () => "", readBody: async () => ({}),
    });
    let body: { threads: Array<{ threadId: string; state: string }>; total: number; page: number; pageSize: number } | undefined;
    await route({ res: {}, url: new URL(`http://x/api/internal/threads${query}`), path: "/api/internal/threads", method: "GET",
      json: (_res: unknown, _status: number, value: never) => { body = value; } } as never);
    return body!;
  }

  it("gives the newest 100 first and the older ones on page 2, with the total", async () => {
    const first = await page("");
    expect(first).toMatchObject({ total: 130, page: 1, pageSize: 100 });
    expect(first.threads).toHaveLength(100);
    expect(first.threads[0]!.threadId).toBe("t-129");
    const second = await page("?page=2");
    expect(second).toMatchObject({ total: 130, page: 2 });
    expect(second.threads.map((thread) => thread.threadId)).toEqual(Array.from({ length: 30 }, (_, index) => `t-${29 - index}`));
    expect((await page("?page=0")).page).toBe(1);
  });

  it("only looks up live state for threads returned by the requested page", async () => {
    const lookedUp = new Set<string>();
    const second = await page("?page=2", (threadId) => {
      lookedUp.add(threadId);
      return threadId === "t-29";
    });

    expect(second.threads[0]).toMatchObject({ threadId: "t-29", state: "running" });
    expect(lookedUp).toEqual(new Set(Array.from({ length: 30 }, (_, index) => `t-${index}`)));
  });
});

/** A real coordinator on an in-memory runtime store, and that store to seed assignments into. */
function memoryCoordinator(): { coordinator: RuntimeCoordinator; runtime: runtimeStores.RuntimeStore } {
  const stores: runtimeStores.RuntimeStore[] = [];
  const open = runtimeStores.openRuntimeStore;
  const factory = vi.spyOn(runtimeStores, "openRuntimeStore").mockImplementation((path) => {
    const store = open(path);
    stores.push(store);
    return store;
  });
  const host: CoordinatorHost = {
    validate: () => undefined, busy: () => false, run: async () => ({ ok: true, text: "" }),
    report: () => {}, changed: () => {}, names: () => ({ requester: "Lead", assignee: "Lead" }),
    park: () => {}, levelOf: () => ({ level: "ask" }), chiefOf: () => false,
  };
  const coordinator = new RuntimeCoordinator({ dataDir: ":memory:", host });
  factory.mockRestore();
  coordinator.active();
  const runtime = stores[0];
  if (!runtime) throw new Error("runtime store was not opened");
  return { coordinator, runtime };
}

describe("list_threads with the real runtime store", () => {
  it("recovers only this conversation's readable child results, even beyond its thread pages", async () => {
    const { coordinator, runtime } = memoryCoordinator();
    try {
      const now = Date.now();
      const root: Assignment = {
        id: "root", rootId: "root", depth: 0, origin: { kind: "person", source: "chat" }, requester: { kind: "person" },
        assignee: { botId: lead.id, destination: { kind: "standing_thread", threadId: "t-own" } },
        mode: "work", reply: "resume", brief: "", status: "completed", level: "ask", levelSource: "own",
        executions: 1, restarts: 0, createdAt: now - 100, lastActivityAt: now, finishedAt: now, result: "", rework: false, version: 1,
      };
      const child: Assignment = {
        ...root, id: "visible", parentId: root.id, depth: 1,
        requester: { kind: "bot_turn", botId: lead.id, threadId: "t-own" },
        assignee: { botId: ops.id, destination: { kind: "work_thread", threadId: "t-result" } }, result: "Export verified.",
      };
      const rows = [root, child,
        { ...child, id: "hidden-thread", assignee: { ...child.assignee, destination: { kind: "work_thread" as const, threadId: "t-private" } } },
        { ...child, id: "hidden-bot", assignee: { ...child.assignee, botId: "bot-hidden" } },
        { ...child, id: "other-conversation", requester: { ...child.requester, threadId: "t-other" } },
        { ...child, id: "nested", parentId: child.id, requester: { ...child.requester, botId: ops.id, threadId: "t-result" } },
      ];
      for (const row of rows) runtime.insert(row, { kind: "enqueued", at: row.createdAt });
      const before = runtime.all();
      const route = createInternalThreadRoutes({
        store: { bot: (id: string) => [lead, ops].find((bot) => bot.id === id), bots: [lead, ops], tasks: () => [task("t-own", "Own")] } as never,
    roomFeedsBot: () => true,
        coordinator, from: lead, fromThreadId: "t-own", ownsThread: () => true, shown: (threadId) => threadId !== "t-private", mainThreadTasks: () => [],
        threadBusy: () => false, queuedThreadPosition: () => null, queuedReason: () => "", readBody: async () => ({}),
      });
      let body: { threads: unknown[]; recentlySettled: unknown[] } | undefined;
      await route({ res: {}, url: new URL("http://x/api/internal/threads?page=3"), path: "/api/internal/threads", method: "GET",
        json: (_res: unknown, _status: number, value: never) => { body = value; } } as never);
      expect(body?.threads).toEqual([]);
      expect(body?.recentlySettled).toEqual([expect.objectContaining({ id: child.id, botName: ops.name, status: "completed", resultPreview: "Export verified." })]);
      expect(body?.recentlySettled[0]).not.toHaveProperty("result");
      expect(runtime.all()).toEqual(before);
    } finally {
      coordinator.close();
    }
  });

  it("keeps a child that settled inside the window after its parent finished outside it", async () => {
    const { coordinator, runtime } = memoryCoordinator();
    try {
      const now = Date.now();
      const day = 24 * 60 * 60 * 1000;
      const root: Assignment = {
        id: "root", rootId: "root", depth: 0, origin: { kind: "person", source: "chat" }, requester: { kind: "person" },
        assignee: { botId: lead.id, destination: { kind: "standing_thread", threadId: "t-own" } },
        mode: "work", reply: "resume", brief: "", status: "completed", level: "ask", levelSource: "own",
        executions: 1, restarts: 0, createdAt: now - 10 * day, lastActivityAt: now - 10 * day, finishedAt: now - 10 * day, result: "", rework: false, version: 1,
      };
      const late: Assignment = {
        ...root, id: "late", parentId: root.id, depth: 1, reply: "none",
        requester: { kind: "bot_turn", botId: lead.id, threadId: "t-own" },
        assignee: { botId: ops.id, destination: { kind: "work_thread", threadId: "t-result" } },
        createdAt: now - 9 * day, lastActivityAt: now - 2 * day, finishedAt: now - 2 * day, result: "Export verified.",
      };
      for (const row of [root, late]) runtime.insert(row, { kind: "enqueued", at: row.createdAt });
      const route = createInternalThreadRoutes({
        store: { bot: (id: string) => [lead, ops].find((bot) => bot.id === id), bots: [lead, ops], tasks: () => [task("t-own", "Own")] } as never,
    roomFeedsBot: () => true,
        coordinator, from: lead, fromThreadId: "t-own", ownsThread: () => true, shown: () => true, mainThreadTasks: () => [],
        threadBusy: () => false, queuedThreadPosition: () => null, queuedReason: () => "", readBody: async () => ({}),
      });
      let body: { recentlySettled: unknown[] } | undefined;
      await route({ res: {}, url: new URL("http://x/api/internal/threads"), path: "/api/internal/threads", method: "GET",
        json: (_res: unknown, _status: number, value: never) => { body = value; } } as never);
      expect(body?.recentlySettled).toEqual([expect.objectContaining({ id: "late", botName: ops.name, status: "completed", resultPreview: "Export verified." })]);
    } finally {
      coordinator.close();
    }
  });

  it("reads the live assignments once for a full page without changing their states or queue details", async () => {
    const { coordinator, runtime } = memoryCoordinator();
    try {
      const insert = (id: string, threadId: string, patch: Partial<Assignment> = {}) => {
        const row: Assignment = {
          id, rootId: id, depth: 0, origin: { kind: "person", source: "chat" }, requester: { kind: "person" },
          assignee: { botId: lead.id, destination: { kind: "standing_thread", threadId } },
          mode: "work", reply: "resume", brief: "", status: "queued", level: "ask", levelSource: "own",
          executions: 0, restarts: 0, createdAt: 10, lastActivityAt: 10, result: "", rework: false, version: 1, ...patch,
        };
        runtime.insert(row, { kind: "enqueued", at: 10 });
      };
      const many = Array.from({ length: 100 }, (_, index) => ({ ...task(`t-${index}`, `Event ${index}`), createdAt: index }));
      many[96] = { ...many[96], activity: "waiting-on-you", closedBy: { botId: lead.id, name: lead.name, at: 2 } };
      many[92] = { ...many[92], activity: "waiting-on-you", closedBy: { botId: lead.id, name: lead.name, at: 2 } };
      insert("finished-parent", "t-95", { status: "completed", assignee: { botId: lead.id, destination: { kind: "room_thread", threadId: "t-95", groupId: "" } } });
      insert("empty-group-first", "t-95", { parentId: "finished-parent", createdAt: 1, assignee: { botId: lead.id, destination: { kind: "room_thread", threadId: "t-95", groupId: "" } } });
      insert("empty-group-only", "t-94", { assignee: { botId: lead.id, destination: { kind: "room_thread", threadId: "t-94", groupId: "" } } });
      for (let i = 0; i < 100; i++) if (![92, 94, 96, 97, 98].includes(i)) insert(`queued-${i}`, `t-${i}`);
      insert("first-queued", "t-90", { createdAt: 1 });
      insert("wrong-bot-queued", "t-peer", { createdAt: 0 });
      insert("peer-first", "t-peer", { createdAt: 1, assignee: { botId: ops.id, destination: { kind: "standing_thread", threadId: "t-peer" } } });
      insert("peer-later", "t-peer", { createdAt: 2, assignee: { botId: ops.id, destination: { kind: "standing_thread", threadId: "t-peer" } } });
      const peer = task("t-peer", "Peer", { botId: lead.id, name: lead.name, at: 100 });
      insert("group-parked", "t-99", { status: "needs_input", assignee: { botId: lead.id, destination: { kind: "room_thread", threadId: "t-99", groupId: "g" } } });
      insert("waiting-for-child", "t-98", { status: "waiting", question: "stale question" });
      insert("direct-parked", "t-96", { status: "needs_input" });
      insert("source", "t-97", { status: "running", executions: 1, createdAt: 1 });
      const route = createInternalThreadRoutes({
        store: { bot: () => undefined, bots: [lead, ops], tasks: (id: string) => id === lead.id ? many : [peer] } as never,
    roomFeedsBot: () => true,
        coordinator, from: lead, fromThreadId: "t-own", ownsThread: () => true, shown: () => true, mainThreadTasks: () => [],
        threadBusy: (_botId, threadId) => threadId === "t-99" || threadId === "t-98",
        queuedThreadPosition: () => null, queuedReason: (node, showTitle) => `${node.id}:${node.kind}:${showTitle ? "own" : "peer"}`, readBody: async () => ({}),
      });
      const all = vi.spyOn(runtime, "all");
      try {
        let body: { threads: Array<Record<string, unknown>>; total: number; page: number } | undefined;
        await route({ res: {}, url: new URL("http://x/api/internal/threads"), path: "/api/internal/threads", method: "GET",
          json: (_res: unknown, _status: number, value: never) => { body = value; } } as never);
        expect(body).toMatchObject({ total: 101, page: 1 });
        const rows = body?.threads ?? [];
        expect(rows).toHaveLength(100);
        expect(rows.find(row => row.threadId === "t-99")).toMatchObject({ state: "waiting-on-you" });
        expect(rows.find(row => row.threadId === "t-98")).toMatchObject({ state: "running" });
        expect(rows.find(row => row.threadId === "t-96")).toMatchObject({ state: "waiting-on-you" });
        expect(rows.find(row => row.threadId === "t-92")).toMatchObject({ state: "closed" });
        expect(rows.find(row => row.threadId === "t-94")).toMatchObject({ state: "idle" });
        expect(rows.find(row => row.threadId === "t-97")).toMatchObject({ state: "queued", delegationId: undefined });
        expect(rows.find(row => row.threadId === "t-95")).toMatchObject({ state: "queued", delegationId: "empty-group-first", waiting: "empty-group-first:assignment:own" });
        expect(rows.find(row => row.threadId === "t-90")).toMatchObject({ state: "queued", delegationId: "first-queued", waiting: "first-queued:work:own" });
        expect(rows.find(row => row.threadId === "t-peer")).toMatchObject({ botId: ops.id, own: false, state: "queued", delegationId: "peer-first", waiting: "peer-first:work:peer" });
        const liveReads = all.mock.calls.filter(([filter]) => filter?.nonTerminal === true);
        expect(liveReads).toHaveLength(1);
        all.mockClear();
        await route({ res: {}, url: new URL("http://x/api/internal/threads?page=3"), path: "/api/internal/threads", method: "GET",
          json: (_res: unknown, _status: number, value: never) => { body = value; } } as never);
        expect(body).toMatchObject({ threads: [], total: 101, page: 3 });
        expect(all.mock.calls.filter(([filter]) => filter?.nonTerminal === true)).toHaveLength(0);
      } finally {
        all.mockRestore();
      }
    } finally {
      coordinator.close();
    }
  });
});

describe("rename_thread on the conversation the turn speaks in", () => {
  async function rename(body: unknown, opts: { own?: TaskRecord; owns?: boolean; room?: { memberIds: string[]; openedByBotId?: string } } = {}) {
    const own = opts.own ?? task("t-own", "Terminei o design e a skill de carrossel pra cl…");
    const renamed: Array<[string, string, string]> = [];
    const roomThread = { ...task("t-own", "Launch plan"), openedByBotId: opts.room?.openedByBotId };
    const route = createInternalThreadRoutes({
      store: {
        bot: () => lead, bots: [lead, ops], tasks: () => [own],
        taskByThread: (botId: string, threadId: string) => botId === lead.id && threadId === own.threadId ? own : undefined,
        renameTask: (botId: string, threadId: string, title: string) => { renamed.push([botId, threadId, title]); return { ...own, title }; },
        groupByThread: (threadId: string) => opts.room && threadId === "t-own" ? { id: "room-1", memberIds: opts.room.memberIds } : undefined,
        groupTaskByThread: (groupId: string, threadId: string) => groupId === "room-1" && threadId === "t-own" ? roomThread : undefined,
        patchGroupTask: (groupId: string, threadId: string, patch: { title: string }) => { renamed.push([groupId, threadId, patch.title]); return Object.assign(roomThread, { title: patch.title }); },
      } as never,
      coordinator: {} as never,
    roomFeedsBot: () => true,
      from: lead, fromThreadId: "t-own", ownsThread: (botId: string) => opts.room ? opts.room.memberIds.includes(botId) : opts.owns ?? true, shown: () => true, mainThreadTasks: () => [],
      threadBusy: () => false, queuedThreadPosition: () => null, queuedReason: () => "",
      readBody: async () => body,
    });
    let status = 0;
    let answer: Record<string, unknown> | undefined;
    await route({ res: {}, path: "/api/internal/thread-title", method: "POST", json: (_res: unknown, code: number, value: never) => { status = code; answer = value; } } as never);
    return { status, answer: answer!, renamed };
  }

  it("renames only its own current thread, trimmed to one line of at most 80 characters", async () => {
    const { status, answer, renamed } = await rename({ title: `  ACME:\n carousel design ${"x".repeat(100)}` });
    expect(status).toBe(200);
    expect(renamed).toHaveLength(1);
    expect(renamed[0]!.slice(0, 2)).toEqual(["bot-lead", "t-own"]);
    expect(renamed[0]![2]).toMatch(/^ACME: carousel design x+$/);
    expect(renamed[0]![2]).toHaveLength(80);
    expect(answer).toMatchObject({ title: renamed[0]![2], previous: "Terminei o design e a skill de carrossel pra cl…" });
  });

  it("refuses an empty title, a conversation that is not the sender's, a room's thread and an automation's chat", async () => {
    expect((await rename({ title: "   " })).status).toBe(400);
    expect((await rename({ title: "New name" }, { owns: false })).status).toBe(403);
    const room = await rename({ title: "New name" }, { own: task("t-room", "Room thread") });
    expect(room.status).toBe(404);
    for (const own of [task("t-own", "Daily brief · Results"), { ...task("t-own", "Run"), routineRunId: "run-1" } as TaskRecord]) {
      const refused = await rename({ title: "New name" }, { own });
      expect(refused.status).toBe(409);
      expect(refused.renamed).toEqual([]);
    }
  });

  it("lets the bot that opened a room thread rename it, and only that bot", async () => {
    const opened = await rename({ title: "Launch plan · waiting on design" }, { room: { memberIds: [lead.id, ops.id], openedByBotId: lead.id } });
    expect(opened.status).toBe(200);
    expect(opened.renamed).toEqual([["room-1", "t-own", "Launch plan · waiting on design"]]);
    expect(opened.answer).toMatchObject({ title: "Launch plan · waiting on design", previous: "Launch plan" });
    for (const openedByBotId of [ops.id, undefined]) {
      const refused = await rename({ title: "New name" }, { room: { memberIds: [lead.id, ops.id], openedByBotId } });
      expect(refused.status).toBe(403);
      expect(refused.renamed).toEqual([]);
    }
    const left = await rename({ title: "New name" }, { room: { memberIds: [ops.id], openedByBotId: lead.id } });
    expect(left.status).toBe(404);
    expect(left.renamed).toEqual([]);
    const stranger = await rename({ title: "New name" }, { room: { memberIds: [ops.id], openedByBotId: ops.id } });
    expect(stranger.status).toBe(403);
    expect(stranger.renamed).toEqual([]);
  });
});

describe("set_main_thread on the sender's own threads", () => {
  const leadTasks = [
    task("t-own", "Today"),
    { ...task("t-yesterday", "Yesterday"), projectId: "f-clients" } as TaskRecord,
    { ...task("t-run", "Daily brief run"), routineRunId: "run-1" } as TaskRecord,
    { ...task("t-archived", "Old"), archivedAt: 3 } as TaskRecord,
  ];
  async function setMain(body: unknown, opts: { owns?: boolean } = {}) {
    const patched: Array<[string, Partial<BotRecord>]> = [];
    const taskPatched: Array<[string, string, Partial<TaskRecord>]> = [];
    const route = createInternalThreadRoutes({
      store: {
        bot: () => lead, bots: [lead, ops], tasks: (id: string) => id === lead.id ? leadTasks : tasks[id] ?? [],
        taskByThread: (botId: string, threadId: string) => (botId === lead.id ? leadTasks : tasks[botId] ?? []).find((one) => one.threadId === threadId),
        patchBot: (botId: string, patch: Partial<BotRecord>) => { patched.push([botId, patch]); return lead; },
        patchTask: (botId: string, threadId: string, patch: Partial<TaskRecord>) => { taskPatched.push([botId, threadId, patch]); return leadTasks[0]; },
      } as never,
      coordinator: {} as never,
    roomFeedsBot: () => true,
      from: lead, fromThreadId: "t-own", ownsThread: () => opts.owns ?? true, shown: () => true,
      mainThreadTasks: (botId: string) => botId === lead.id ? leadTasks : [],
      threadBusy: () => false, queuedThreadPosition: () => null, queuedReason: () => "",
      readBody: async () => body,
    });
    let status = 0;
    let answer: Record<string, unknown> | undefined;
    await route({ res: {}, path: "/api/internal/main-thread", method: "POST", json: (_res: unknown, code: number, value: never) => { status = code; answer = value; } } as never);
    return { status, answer: answer!, patched, taskPatched };
  }

  it("makes the thread it speaks in, or one of its own it names, its main thread", async () => {
    const here = await setMain({});
    expect(here.status).toBe(200);
    expect(here.patched).toEqual([["bot-lead", { mainThreadChoice: "t-own", mainThreadKept: undefined }]]);
    expect(here.taskPatched).toEqual([]);
    const named = await setMain({ mainThreadId: "t-yesterday" });
    expect(named.answer).toMatchObject({ threadId: "t-yesterday", title: "Yesterday" });
    expect(named.patched).toEqual([["bot-lead", { mainThreadChoice: "t-yesterday", mainThreadKept: undefined }]]);
    expect(named.taskPatched).toEqual([["bot-lead", "t-yesterday", { projectId: undefined }]]);
  });

  it("clears its own choice so the main thread goes back to the default", async () => {
    const cleared = await setMain({ clear: true });
    expect(cleared.status).toBe(200);
    expect(cleared.patched).toEqual([["bot-lead", { mainThreadChoice: undefined, mainThreadKept: undefined }]]);
  });

  it("refuses a teammate's thread, an automation run, an archived thread and a sender that does not own its conversation", async () => {
    const teammate = await setMain({ mainThreadId: "t-ops-busy" });
    expect(teammate.status).toBe(404);
    expect((await setMain({ mainThreadId: "t-run" })).status).toBe(409);
    expect((await setMain({ mainThreadId: "t-archived" })).status).toBe(409);
    expect((await setMain({}, { owns: false })).status).toBe(403);
    expect((await setMain({ clear: true }, { owns: false })).patched).toEqual([]);
    for (const threadId of ["t-ops-busy", "t-run", "t-archived"]) expect((await setMain({ mainThreadId: threadId })).patched).toEqual([]);
  });
});

describe("chat_folders on the sender's own folders and threads", () => {
  function setup(opts: { owns?: boolean; mainThreadId?: string } = {}) {
    const bot = { ...lead, projects: [{ id: "f-clients", name: "Clients", emoji: "💼" }, { id: "f-a", name: "Same" }, { id: "f-b", name: "same" }] } as BotRecord;
    const own = [{ ...task("t-own", "Today"), projectId: "f-clients" } as TaskRecord, task("t-old", "Acme review"), { ...task("t-hidden", "Owner only"), projectId: "f-clients" } as TaskRecord];
    const created: Array<[string, string, string | null | undefined]> = [];
    const patched: Array<[string, string, Partial<TaskRecord>]> = [];
    const store = {
      bot: (id: string) => id === lead.id ? bot : ops, bots: [bot, ops],
      tasks: (id: string) => id === lead.id ? own : tasks[id] ?? [],
      taskByThread: (botId: string, threadId: string) => (botId === lead.id ? own : tasks[botId] ?? []).find((one) => one.threadId === threadId),
      project: (botId: string, id: string) => botId === lead.id ? bot.projects!.find((one) => one.id === id) : undefined,
      createProject: (botId: string, name: string, emoji?: string | null) => {
        created.push([botId, name, emoji]);
        const project = { id: `f-new-${created.length}`, name, ...(emoji ? { emoji } : {}) };
        bot.projects = [...bot.projects!, project];
        return project;
      },
      patchTask: (botId: string, threadId: string, patch: Partial<TaskRecord>) => { patched.push([botId, threadId, patch]); return own[0]; },
    };
    async function call(method: string, path: string, body: unknown = {}) {
      const route = createInternalThreadRoutes({
        store: store as never, coordinator: {} as never,
    roomFeedsBot: () => true,
        from: lead, fromThreadId: "t-own", ownsThread: () => opts.owns ?? true, shown: (id) => id !== "t-hidden", mainThreadTasks: () => [],
        ...(opts.mainThreadId !== undefined ? { mainThreadId: () => opts.mainThreadId } : {}),
        threadBusy: () => false, queuedThreadPosition: () => null, queuedReason: () => "",
        readBody: async () => body,
      });
      let status = 0;
      let answer: Record<string, unknown> | undefined;
      await route({ res: {}, url: new URL(`http://x${path}`), path, method, json: (_res: unknown, code: number, value: never) => { status = code; answer = value; } } as never);
      return { status, answer: answer! };
    }
    return { call, created, patched };
  }

  it("lists its own folders with the threads it may see in each", async () => {
    const { status, answer } = await setup().call("GET", "/api/internal/folders");
    expect(status).toBe(200);
    expect(answer.folders).toEqual([
      { id: "f-clients", name: "Clients", emoji: "💼", threads: [{ threadId: "t-own", title: "Today" }] },
      { id: "f-a", name: "Same", threads: [] },
      { id: "f-b", name: "same", threads: [] },
    ]);
  });

  it("creates a folder, and gives back the one it already has under that name instead of a second", async () => {
    const { call, created } = setup();
    const made = await call("POST", "/api/internal/folders", { name: "  Acme  ", emoji: "📁" });
    expect(made.status).toBe(200);
    expect(created).toEqual([["bot-lead", "Acme", "📁"]]);
    expect(made.answer).toMatchObject({ folder: { name: "Acme", emoji: "📁" } });
    const again = await call("POST", "/api/internal/folders", { name: "clients" });
    expect(again.answer).toMatchObject({ folder: { id: "f-clients" }, existed: true });
    expect(created).toHaveLength(1);
  });

  it("refuses a missing or too long name, a bad emoji and a sender that does not own its conversation", async () => {
    const { call, created } = setup();
    for (const body of [{}, { name: "   " }, { name: 7 }, { name: "x".repeat(81) }, { name: "Ok", emoji: "folder" }]) {
      expect((await call("POST", "/api/internal/folders", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await setup({ owns: false }).call("POST", "/api/internal/folders", { name: "Ok" })).status).toBe(403);
    expect((await setup({ owns: false }).call("GET", "/api/internal/folders")).status).toBe(403);
    expect(created).toEqual([]);
  });

  it("moves one of its own threads into a folder by id or name, and out of its folder", async () => {
    const { call, patched } = setup();
    const byName = await call("POST", "/api/internal/folders/move", { moveThreadId: "t-old", folder: "CLIENTS" });
    expect(byName.status).toBe(200);
    expect(byName.answer).toMatchObject({ threadId: "t-old", title: "Acme review", folder: { id: "f-clients", name: "Clients" } });
    expect((await call("POST", "/api/internal/folders/move", { folder: "f-a" })).status).toBe(200);
    const out = await call("POST", "/api/internal/folders/move", { moveThreadId: "t-old", folder: "" });
    expect(out.answer).toMatchObject({ threadId: "t-old", folder: null });
    expect(patched).toEqual([["bot-lead", "t-old", { projectId: "f-clients" }], ["bot-lead", "t-own", { projectId: "f-a" }], ["bot-lead", "t-old", { projectId: undefined }]]);
  });

  it("refuses a teammate's or hidden thread, an unknown or ambiguous folder, a bad argument and a sender that does not own its conversation", async () => {
    const { call, patched } = setup();
    expect((await call("POST", "/api/internal/folders/move", { moveThreadId: "t-ops-busy", folder: "Clients" })).status).toBe(404);
    expect((await call("POST", "/api/internal/folders/move", { moveThreadId: "t-hidden", folder: "Clients" })).status).toBe(404);
    expect((await call("POST", "/api/internal/folders/move", { moveThreadId: "t-old", folder: "Nope" })).status).toBe(404);
    expect((await call("POST", "/api/internal/folders/move", { moveThreadId: "t-old", folder: "same" })).status).toBe(409);
    expect((await call("POST", "/api/internal/folders/move", { moveThreadId: "t-old" })).status).toBe(400);
    expect((await call("POST", "/api/internal/folders/move", { moveThreadId: 3, folder: "Clients" })).status).toBe(400);
    expect((await setup({ owns: false }).call("POST", "/api/internal/folders/move", { folder: "Clients" })).status).toBe(403);
    expect(patched).toEqual([]);
  });

  it("refuses moving the bot's main thread into a folder, allows ungrouping it, and omits it from folder lists", async () => {
    const { call, patched } = setup({ mainThreadId: "t-own" });
    const listed = await call("GET", "/api/internal/folders");
    expect(listed.status).toBe(200);
    expect(listed.answer.folders).toEqual([
      { id: "f-clients", name: "Clients", emoji: "💼", threads: [] },
      { id: "f-a", name: "Same", threads: [] },
      { id: "f-b", name: "same", threads: [] },
    ]);
    const refused = await call("POST", "/api/internal/folders/move", { moveThreadId: "t-own", folder: "Clients" });
    expect(refused.status).toBe(409);
    expect(patched).toEqual([]);
    const ungrouped = await call("POST", "/api/internal/folders/move", { moveThreadId: "t-own", folder: "" });
    expect(ungrouped.status).toBe(200);
    expect(patched).toEqual([["bot-lead", "t-own", { projectId: undefined }]]);
  });
});

describe("close_thread on a thread where a question waits", () => {
  it("ends a teammate's question parked there and closes it; a turn parked on teammates still refuses", async () => {
    const { coordinator, runtime } = memoryCoordinator();
    try {
      const insert = (id: string, botId: string, threadId: string, patch: Partial<Assignment> = {}) => runtime.insert({
        id, rootId: "root", depth: 0, origin: { kind: "person", source: "chat" }, requester: { kind: "person" },
        assignee: { botId, destination: { kind: "standing_thread", threadId } },
        mode: "work", reply: "resume", brief: "", status: "needs_input", level: "ask", levelSource: "own",
        executions: 1, restarts: 0, createdAt: 10, lastActivityAt: 10, result: "", rework: false, version: 1, ...patch,
      }, { kind: "enqueued", at: 10 });
      insert("root", lead.id, "t-lead-job");
      insert("asked", ops.id, "t-ops-asked", { parentId: "root", depth: 1, requester: { kind: "bot_turn", botId: lead.id, threadId: "t-lead-job" }, question: "which repository?" });
      const owned: Record<string, TaskRecord[]> = { [lead.id]: [task("t-lead-job", "Release")], [ops.id]: [task("t-ops-asked", "Tag the release", { botId: lead.id, name: lead.name, at: 5 })] };
      const closed: string[] = [];
      const route = createInternalThreadRoutes({
        store: { groupByThread: () => undefined, bot: (id: string) => [lead, ops].find((bot) => bot.id === id), bots: [lead, ops], tasks: (id: string) => owned[id] ?? [],
          taskByThread: (botId: string, threadId: string) => owned[botId]?.find((one) => one.threadId === threadId) ?? null,
          appendMessage: () => {}, patchTask: () => {}, setTaskClosedBy: (_botId: string, threadId: string) => { closed.push(threadId); } } as never,
    roomFeedsBot: () => true,
        coordinator, from: lead, fromThreadId: "t-own", ownsThread: () => true, shown: () => true, mainThreadTasks: () => [],
        threadBusy: () => false, queuedThreadPosition: () => null, queuedReason: () => "", readBody: async () => ({}),
      });
      const close = async (threadId: string) => {
        let reply: { status: number; body: Record<string, unknown> } | undefined;
        await route({ res: {}, url: new URL(`http://x/api/internal/threads/${threadId}/close`), path: `/api/internal/threads/${threadId}/close`, method: "POST",
          json: (_res: unknown, status: number, body: never) => { reply = { status, body }; } } as never);
        return reply!;
      };

      expect(coordinator.awaitingAnswer("t-ops-asked")).toBe(true);
      expect(await close("t-ops-asked")).toMatchObject({ status: 200, body: { closed: true, threadId: "t-ops-asked" } });
      expect(closed).toEqual(["t-ops-asked"]);
      expect(runtime.get("asked")).toMatchObject({ status: "cancelled", outcome: "stopped" });
      expect(coordinator.awaitingAnswer("t-ops-asked")).toBe(false);
      insert("resting", lead.id, "t-lead-other", { rootId: "resting", id: "resting" });
      owned[lead.id]!.push(task("t-lead-other", "Waits on teammates"));
      expect(await close("t-lead-other")).toMatchObject({ status: 409 });
      expect(runtime.get("resting")).toMatchObject({ status: "needs_input" });

      insert("asked-2", ops.id, "t-ops-both", { id: "asked-2", rootId: "root-2", parentId: undefined, question: "which branch?" });
      insert("queued", ops.id, "t-ops-both", { id: "queued", rootId: "queued", status: "queued" });
      owned[ops.id]!.push(task("t-ops-both", "Question and more work", { botId: lead.id, name: lead.name, at: 6 }));
      expect(await close("t-ops-both")).toMatchObject({ status: 409 });
      expect(runtime.get("asked-2")).toMatchObject({ status: "needs_input" });
      expect(closed).toEqual(["t-ops-asked"]);
    } finally {
      coordinator.close();
    }
  });
});

describe("list_threads on a bot with many threads (server/routes/internal-threads.ts)", () => {
  const many = Array.from({ length: 300 }, (_, at) => task(`t-${at}`, `Thread ${at}`));
  async function list(deps: { shown(id: string): boolean; shownIn?(): (id: string) => boolean }) {
    const route = createInternalThreadRoutes({
      store: { bot: () => lead, bots: [lead], tasks: () => many } as never,
      coordinator: { requestedFrom: () => [], awaitingAnswer: () => false, activeDirect: () => false, releaseParkedIn: () => {}, threadActivity: () => ({ awaitingAnswer: new Set(), activeDirect: new Set(), queued: new Map() }) } as never,
    roomFeedsBot: () => true,
      from: lead, fromThreadId: "t-own", ownsThread: () => true, mainThreadTasks: () => [], ...deps,
      threadBusy: () => false, queuedThreadPosition: () => null, queuedReason: () => "", readBody: async () => ({}),
    });
    let body: { threads: Array<{ threadId: string }> } | undefined;
    await route({ res: {}, url: new URL("http://x/api/internal/threads"), path: "/api/internal/threads", method: "GET", json: (_res: unknown, _status: number, value: never) => { body = value; } } as never);
    return body!.threads.map((thread) => thread.threadId);
  }

  it("works out what does not depend on the thread once for the whole list, and gives the same threads", async () => {
    let passes = 0, asked = 0;
    const hidden = (id: string) => id === "t-7" || id === "t-250";
    const listed = await list({
      shown: () => { throw new Error("asked one thread at a time"); },
      shownIn: () => { passes += 1; return (id) => { asked += 1; return !hidden(id); }; },
    });
    expect(passes).toBe(1);
    expect(asked).toBe(300);
    expect(listed).not.toContain("t-7");
    expect(listed).toEqual(await list({ shown: (id) => !hidden(id) }));
  });
});

describe("close_thread with archive (server/routes/internal-threads.ts)", () => {
  function setup(owned: Record<string, TaskRecord[]>, body: unknown, onPatch?: (task: TaskRecord, patch: Partial<TaskRecord>) => unknown, read?: (id?: string) => void, prepare?: Parameters<typeof createInternalThreadRoutes>[0]["prepareArchiveRead"]) {
    const patches: Array<{ threadId: string; patch: Partial<TaskRecord> }> = [];
    const closed: string[] = [];
    const route = createInternalThreadRoutes({
      store: { groupByThread: () => undefined, bot: (id: string) => [lead, ops].find((bot) => bot.id === id), bots: [lead, ops], tasks: (id: string) => owned[id] ?? [],
        taskByThread: (botId: string, threadId: string) => owned[botId]?.find((one) => one.threadId === threadId) ?? null,
        appendMessage: () => ({ id: "close-line" }), patchTask: (botId: string, threadId: string, patch: Partial<TaskRecord>) => {
          patches.push({ threadId, patch });
          const one = owned[botId]?.find((task) => task.threadId === threadId);
          if (one && onPatch?.(one, patch) === null) return null;
          return one;
        },
        setTaskClosedBy: (_botId: string, threadId: string) => { closed.push(threadId); } } as never,
      coordinator: { awaitingAnswer: () => false, activeDirect: () => false, releaseParkedIn: () => {} } as never,
      prepareArchiveRead: prepare ?? ((_, id) => read && Object.assign(() => read(id), { archiveReadId: "generation" })),
      roomFeedsBot: () => true,
      from: lead, fromThreadId: "t-own", ownsThread: () => true, shown: () => true, mainThreadTasks: () => [],
      threadBusy: () => false, queuedThreadPosition: () => null, queuedReason: () => "", readBody: async () => body,
    });
    const close = async (threadId: string) => {
      let reply: { status: number; body: Record<string, unknown> } | undefined;
      await route({ res: {}, url: new URL(`http://x/api/internal/threads/${threadId}/close`), path: `/api/internal/threads/${threadId}/close`, method: "POST",
        json: (_res: unknown, status: number, value: never) => { reply = { status, body: value }; } } as never);
      return reply!;
    };
    const archivedIds = () => patches.filter(({ patch }) => typeof patch.archivedAt === "number").map(({ threadId }) => threadId);
    return { close, closed, archivedIds };
  }
  const opened = { botId: lead.id, name: lead.name, at: 5 };

  it("archives without clearing unread when read preparation fails", async () => {
    const target = { ...task("t-done", "Export CSV", opened), unread: true };
    const prepare = vi.fn(() => { throw new Error("journal unavailable"); });
    const { close } = setup({ [ops.id]: [target] }, { archive: true }, (item, patch) => Object.assign(item, patch), undefined, prepare);
    expect(await close(target.threadId)).toMatchObject({ status: 200, body: { archivedNow: true } });
    expect(prepare).toHaveBeenCalledOnce();
    expect(target).toMatchObject({ archivedAt: expect.any(Number), unread: true });
    expect(target).not.toHaveProperty("archiveReadId");
  });

  it("applies the prepared read only after saving the archive", async () => {
    const target = task("t-done", "Export CSV", opened);
    const order: string[] = [];
    const { close } = setup({ [ops.id]: [target] }, { archive: true }, (_, patch) => {
      if (patch.archivedAt) order.push(patch.archiveReadId ?? "missing");
    }, id => order.push(id ?? "missing"));
    await close(target.threadId);
    expect(order).toEqual(["generation", "close-line"]);
  });

  it("does not mark a later post read when archiving a previously closed thread", async () => {
    const target = { ...task("t-done", "Export CSV", opened), closedBy: { botId: ops.id, name: ops.name, at: 2 }, unread: true };
    let read = false;
    const { close } = setup({ [ops.id]: [target] }, { archive: true }, (item, patch) => Object.assign(item, patch), () => { read = true; });
    expect(await close(target.threadId)).toMatchObject({ body: { archivedNow: true, alreadyClosed: true } });
    expect(target).not.toHaveProperty("archiveReadId");
    expect(read).toBe(false);
  });

  it("keeps the mark if the task disappeared before the archive write", async () => {
    const target = task("t-done", "Export CSV", opened);
    let read = false;
    const { close } = setup({ [ops.id]: [target] }, { archive: true }, () => null, () => { read = true; });
    await close(target.threadId);
    expect(read).toBe(false);
  });

  it("keeps the mark if the archive write fails", async () => {
    const target = task("t-done", "Export CSV", opened);
    let read = false;
    const { close } = setup({ [ops.id]: [target] }, { archive: true }, () => { throw new Error("disk full"); }, () => { read = true; });
    await expect(close(target.threadId)).rejects.toThrow("disk full");
    expect(read).toBe(false);
  });

  it("preserves unread when archiving without a verified automation owner", async () => {
    const target = { ...task("t-done", "Export CSV", opened), unread: true };
    const { close } = setup({ [ops.id]: [target] }, { archive: true }, (item, patch) => Object.assign(item, patch));
    expect((await close(target.threadId)).status).toBe(200);
    expect(target.archivedAt).toBeDefined();
    expect(target.unread).toBe(true);
  });

  it("archives a thread it may close when asked, and only then", async () => {
    const owned = { [ops.id]: [task("t-done", "Export CSV", opened), task("t-keep", "Report", opened)] };
    const asked = setup(owned, { archive: true });
    expect(await asked.close("t-done")).toMatchObject({ status: 200, body: { closed: true, archived: true, archivedNow: true } });
    expect(asked.archivedIds()).toEqual(["t-done"]);
    const plain = setup(owned, {});
    expect(await plain.close("t-keep")).toMatchObject({ status: 200, body: { closed: true, archived: false } });
    expect(plain.archivedIds()).toEqual([]);
  });

  it("archives a thread that was already closed, but never one it may not close, a pinned one or one already archived", async () => {
    const owned = { [ops.id]: [
      { ...task("t-closed", "Closed earlier", opened), closedBy: { botId: ops.id, name: ops.name, at: 2 } },
      task("t-theirs", "Ops own work"),
      { ...task("t-pinned", "Pinned", opened), pinned: true },
      { ...task("t-archived", "Archived", opened), archivedAt: 3 },
    ] };
    const { close, closed, archivedIds } = setup(owned, { archive: true });
    expect(await close("t-closed")).toMatchObject({ status: 200, body: { alreadyClosed: true, archived: true, archivedNow: true } });
    expect((await close("t-theirs")).status).toBe(403);
    expect(await close("t-pinned")).toMatchObject({ status: 200, body: { closed: true, archived: false, pinned: true } });
    expect(await close("t-archived")).toMatchObject({ status: 200, body: { closed: true, archived: true } });
    expect(archivedIds()).toEqual(["t-closed"]);
    expect(closed).toEqual(["t-pinned", "t-archived"]);
  });

  it("keeps an unread handoff open for its reader after a plain close", async () => {
    const owned = { [ops.id]: [{ ...task("t-handoff", "Export CSV", opened), unread: true }] };
    const { close } = setup(owned, undefined, (one, patch) => {
      Object.assign(one, patch);
      if (patch.unread === false) one.archivedAt = 9;
    });
    expect(await close("t-handoff")).toMatchObject({ status: 200, body: { closed: true, archived: false } });
    expect(owned[ops.id]![0]!.unread).toBe(true);
  });

  it("refuses an archive value that is not true or false", async () => {
    const { close, closed, archivedIds } = setup({ [ops.id]: [task("t-done", "Export CSV", opened)] }, { archive: "yes" });
    expect((await close("t-done")).status).toBe(400);
    expect(closed).toEqual([]);
    expect(archivedIds()).toEqual([]);
  });
});

describe("a room's threads for a bot (server/routes/internal-threads.ts)", () => {
  const room = { id: "room-1", name: "Ops room", dm: false, memberIds: [lead.id, ops.id] };
  const roomTask = (threadId: string, title: string, extra: Record<string, unknown> = {}) => ({ threadId, title, createdAt: 1, ...extra });

  function setup(threads: Record<string, unknown>[], body: unknown = {}, opts: { prepareArchiveRead?: Parameters<typeof createInternalThreadRoutes>[0]["prepareArchiveRead"]; memberIds?: string[]; feeds?: boolean; dm?: boolean; messages?: Record<string, Record<string, unknown>[]> } = {}) {
    const byId = new Map(threads.map((one) => [String(one.threadId), one]));
    const patches: Array<[string, Record<string, unknown>]> = [];
    const unreadCleared: string[] = [];
    const appended: string[] = [];
    const members = opts.memberIds ?? room.memberIds;
    const group = { ...room, dm: opts.dm ?? room.dm, memberIds: members };
    const route = createInternalThreadRoutes({
      store: {
        bot: (id: string) => [lead, ops].find((one) => one.id === id),
        bots: [lead, ops],
        tasks: () => [],
        group: (id: string) => (id === room.id ? group : undefined),
        groupTasks: () => threads,
        groupByThread: (threadId: string) => (byId.has(threadId) ? group : undefined),
        groupTaskByThread: (_groupId: string, threadId: string) => byId.get(threadId),
        patchGroupTask: (_groupId: string, threadId: string, patch: Record<string, unknown>) => { patches.push([threadId, patch]); return Object.assign(byId.get(threadId)!, patch); },
        markGroupThreadUnread: (_groupId: string, threadId: string) => { unreadCleared.push(threadId); return null; },
        messagesFor: (threadId: string) => opts.messages?.[threadId] ?? [],
        appendMessage: (threadId: string) => { appended.push(threadId); return { id: "close" }; },
      } as never,
      prepareArchiveRead: opts.prepareArchiveRead,
      coordinator: {} as never,
      roomFeedsBot: () => opts.feeds ?? true,
      from: lead, fromThreadId: "t-own", ownsThread: () => true, shown: () => true, mainThreadTasks: () => [],
      threadBusy: () => false, queuedThreadPosition: () => null, queuedReason: () => "",
      readBody: async () => body,
    });
    const call = async (path: string, method: string, url = `http://x${path}`) => {
      let reply: { status: number; body: Record<string, unknown> } | undefined;
      await route({ res: {}, url: new URL(url), path, method, json: (_res: unknown, status: number, value: never) => { reply = { status, body: value }; } } as never);
      return reply!;
    };
    return {
      list: (groupId?: string) => call("/api/internal/threads", "GET", `http://x/api/internal/threads${groupId ? `?groupId=${groupId}` : ""}`),
      close: (threadId: string) => call(`/api/internal/threads/${threadId}/close`, "POST"),
      patches, unreadCleared, appended,
    };
  }

  it("lists a room's threads most recently active first, with who opened each and how it stands", async () => {
    const { list } = setup([
      roomTask("t-old", "Older", { openedByBotId: lead.id, lastThreadOrderAt: 5 }),
      roomTask("t-new", "Newest", { openedByBotId: ops.id, lastThreadOrderAt: 9, working: true, unread: true }),
      roomTask("t-person", "The person's", { lastThreadOrderAt: 7, pinned: true }),
      roomTask("t-gone", "Archived", { openedByBotId: lead.id, archivedAt: 3, lastThreadOrderAt: 11 }),
    ]);
    const { status, body } = await list("room-1");
    expect(status).toBe(200);
    expect(body.total).toBe(4);
    expect((body.threads as Record<string, unknown>[]).map((one) => one.threadId)).toEqual(["t-gone", "t-new", "t-person", "t-old"]);
    expect(body.threads).toMatchObject([
      { threadId: "t-gone", room: true, own: true, state: "idle", archived: true },
      { threadId: "t-new", room: true, own: false, openedBy: "Ops", state: "running", unread: true },
      { threadId: "t-person", room: true, own: false, state: "idle", pinned: true },
      { threadId: "t-old", room: true, own: true, state: "idle" },
    ]);
  });

  it("refuses a room it is not a member of, a one-to-one channel and one that does not feed it", async () => {
    for (const opts of [{ memberIds: [ops.id] }, { dm: true }, { feeds: false }]) {
      const { list } = setup([roomTask("t-a", "A")], {}, opts);
      expect((await list("room-1")).status).toBe(404);
    }
    expect((await setup([]).list("room-9")).status).toBe(404);
  });

  it("excludes the new room close notice from automatic archive reads", async () => {
    const target = roomTask("t-mine", "Deploy notice", { openedByBotId: lead.id });
    const seen: string[] = [];
    const { close } = setup([target], { archive: true }, {
      prepareArchiveRead: () => {
        const items = "closed" in target ? ["prior", "close notice"] : ["prior"];
        return Object.assign(() => { seen.push(...items); }, { archiveReadId: "generation" });
      },
    });
    expect((await close("t-mine")).status).toBe(200);
    expect(target).toHaveProperty("closed");
    expect(seen).toEqual(["prior"]);
  });

  it("preserves room unread on a plain close", async () => {
    const { close, patches, unreadCleared } = setup([roomTask("t-mine", "Deploy notice", { openedByBotId: lead.id, unread: true })], {});
    expect((await close("t-mine")).status).toBe(200);
    expect(unreadCleared).toEqual([]);
    expect(patches).toEqual([["t-mine", { closed: { at: expect.any(Number), by: { kind: "bot", id: lead.id, name: lead.name } } }]]);
  });

  it("closes and archives a room thread without clearing a shared mark for an unknown reader", async () => {
    const { close, patches, unreadCleared, appended } = setup([roomTask("t-mine", "Deploy notice", { openedByBotId: lead.id, unread: true })], { archive: true });
    const { status, body } = await close("t-mine");
    expect(status).toBe(200);
    expect(body).toMatchObject({ closed: true, room: true, closedNow: true, threadId: "t-mine", archived: true, archivedNow: true });
    expect(appended).toEqual(["t-mine"]);
    expect(unreadCleared).toEqual([]);
    expect(patches.map(([, patch]) => patch)).toEqual([
      { closed: { at: expect.any(Number), by: { kind: "bot", id: lead.id, name: lead.name } } },
      { archivedAt: expect.any(Number) },
    ]);
  });

  it("refuses a room thread another bot opened and one the person opened", async () => {
    const other = setup([roomTask("t-theirs", "Ops notice", { openedByBotId: ops.id })], { archive: true });
    expect((await other.close("t-theirs")).status).toBe(403);
    const person = setup([roomTask("t-person", "The person's", { }), { archive: true }]);
    expect((await person.close("t-person")).status).toBe(403);
  });

  it("never lets a first bot post make a thread with no recorded opener the bot's to close", async () => {
    // A thread the person opened over loopback records no starter, and its whole history may be one bot post.
    const empty = setup([roomTask("t-empty", "The person's empty thread")], { archive: true }, {
      messages: { "t-empty": [{ role: "bot", peerPost: {}, from: { botId: lead.id } }] },
    });
    expect((await empty.close("t-empty")).status).toBe(403);
    const spoken = setup([roomTask("t-spoken", "The person's")], { archive: true }, {
      messages: { "t-spoken": [{ role: "user" }, { role: "bot", peerPost: {}, from: { botId: lead.id } }] },
    });
    expect((await spoken.close("t-spoken")).status).toBe(403);
    const legacy = setup([roomTask("t-legacy", "Made before openedByBotId existed")], { archive: true }, {
      messages: { "t-legacy": [{ role: "bot", peerPost: {}, from: { botId: lead.id } }] },
    });
    expect((await legacy.close("t-legacy")).status).toBe(403);
  });

  it("refuses a room thread that still works, keeps a pinned one out of the archive, and never archives the one it speaks in", async () => {
    for (const extra of [{ working: true }, { busyBotId: ops.id }, { activity: "waiting-on-you" }]) {
      const busy = setup([roomTask("t-busy", "Working", { openedByBotId: lead.id, ...extra })], { archive: true });
      expect((await busy.close("t-busy")).status).toBe(409);
    }
    const pinned = setup([roomTask("t-pinned", "Pinned", { openedByBotId: lead.id, pinned: true })], { archive: true });
    expect(await pinned.close("t-pinned")).toMatchObject({ status: 200, body: { archived: false, pinned: true } });
    const speaking = setup([roomTask("t-own", "Speaking in", { openedByBotId: lead.id })], { archive: true });
    expect((await speaking.close("t-own")).status).toBe(400);
  });

  it("refuses a room thread it cannot see", async () => {
    const hidden = setup([roomTask("t-hidden", "Hidden", { openedByBotId: lead.id })], { archive: true }, { feeds: false });
    expect((await hidden.close("t-hidden")).status).toBe(404);
  });
});
