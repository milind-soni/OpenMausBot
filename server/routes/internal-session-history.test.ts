import { describe, expect, it, vi } from "vitest";

import { callRoute } from "./call-route.ts";
import {
  createInternalSessionHistoryRoutes,
  SESSION_READ_MAX_CHARS,
  type InternalSessionHistoryDeps,
  type SessionHistoryBot,
  type SessionHistoryRoom,
} from "./internal-session-history.ts";

const AUTH = { kind: "loopback", scopes: ["admin", "client"] } as const;
const BOT: SessionHistoryBot = { id: "bot-a", name: "Ada", color: "teal", memoryEnabled: true, section: "eng" };

function buildDeps(overrides: Partial<InternalSessionHistoryDeps<SessionHistoryBot>> = {}) {
  const activities: Array<{ roomThreadId: string; bot: SessionHistoryBot; label: string }> = [];
  const deps: InternalSessionHistoryDeps<SessionHistoryBot> = {
    fromThreadId: "t-current",
    bot: (id) => (id === BOT.id ? BOT : undefined),
    connectorThread: (botId, threadId) => (botId === BOT.id && threadId === "t-current" ? {} : null),
    groupByThread: () => undefined,
    taskByThread: (_botId, id) => (id === "t-other" ? { title: "Quarterly review", createdAt: 1, updatedAt: 2 } : undefined),
    activePath: () => [],
    recallThreads: () => ({ roomByThread: new Map<string, SessionHistoryRoom>(), ownThreads: ["t-current", "t-other"] }),
    memoryIds: (botId) => [botId],
    teamMemory: {
      scopedRecall: (scope, enabled, memoryHits) => ({
        hits: [],
        memoryHits,
        teamHits: scope === "team" && enabled ? [{ key: "team-1" }] as never : [],
      }),
      search: (_section, q) => (q ? [{ key: "team-hit" }] as never : []),
    },
    threadLanguage: () => "en",
    appendRecallActivity: (roomThreadId, bot, label) => activities.push({ roomThreadId, bot, label }),
    now: () => Date.UTC(2026, 10, 10, 12, 0, 0),
    reachThreadsImpl: () => ({ threads: [], matches: [], nextBefore: null }) as never,
    recallMessagesImpl: () => [],
    recentMessagesImpl: () => [],
    readMessageTextImpl: () => null,
    searchMemoryFilesImpl: () => [],
    claimRecallCrossingsImpl: (_room, ids) => ({ count: ids.length, threadIds: [...ids] }),
    ...overrides,
  };
  return { deps, activities };
}

describe("internal session history routes", () => {
  it("passes non-matching paths and non-GET requests", async () => {
    const { deps } = buildDeps();
    const handler = createInternalSessionHistoryRoutes(deps);
    expect(await callRoute(handler, { method: "GET", path: "/api/internal/other", auth: AUTH }))
      .toEqual({ status: 404, body: { error: "no route for GET /api/internal/other" } });
    expect(await callRoute(handler, { method: "POST", path: "/api/internal/session-search", auth: AUTH }))
      .toEqual({ status: 404, body: { error: "no route for POST /api/internal/session-search" } });
    expect(await callRoute(handler, { method: "POST", path: "/api/internal/session-read", auth: AUTH }))
      .toEqual({ status: 404, body: { error: "no route for POST /api/internal/session-read" } });
  });

  it("rejects unknown senders and mismatched source conversations", async () => {
    const { deps } = buildDeps();
    const handler = createInternalSessionHistoryRoutes(deps);

    const unknownSearch = await callRoute(handler, {
      method: "GET", path: "/api/internal/session-search?fromBotId=missing&q=hi", auth: AUTH,
    });
    expect(unknownSearch).toEqual({ status: 403, body: { error: "unknown sender" } });

    const wrongThreadRead = await callRoute(createInternalSessionHistoryRoutes(buildDeps({
      connectorThread: () => null,
    }).deps), {
      method: "GET", path: "/api/internal/session-read?fromBotId=bot-a&threadId=t-other&messageId=m-1", auth: AUTH,
    });
    expect(wrongThreadRead).toEqual({ status: 403, body: { error: "source conversation does not belong to sender" } });
  });

  it("validates query parameters and clamps limit in /api/internal/session-search", async () => {
    const recallSpy = vi.fn(() => [{
      threadId: "t-other",
      messageId: "m-2",
      at: 100,
      role: "assistant",
      text: "Found note",
    }]);
    const memorySpy = vi.fn(() => [{ file: "notes.md", snippet: "match" }]);
    const { deps, activities } = buildDeps({
      fromThreadId: "t-room",
      connectorThread: (botId, threadId) => (botId === BOT.id && threadId === "t-room" ? {} : null),
      groupByThread: (threadId) => (threadId === "t-room" ? { name: "Standup" } : undefined),
      recallThreads: () => ({
        roomByThread: new Map<string, SessionHistoryRoom>([["t-room-task", { name: "Standup", tasks: [{ threadId: "t-room-task", title: "Room task" }] }]]),
        ownThreads: ["t-room", "t-other"],
      }),
      recallMessagesImpl: recallSpy as never,
      searchMemoryFilesImpl: memorySpy as never,
    });
    const handler = createInternalSessionHistoryRoutes(deps);

    expect(await callRoute(handler, {
      method: "GET", path: "/api/internal/session-search?fromBotId=bot-a&q=hi&since=bogus", auth: AUTH,
    })).toEqual({ status: 400, body: { error: "since must be a date, or a span like 24h, 3d, today, yesterday" } });

    expect(await callRoute(handler, {
      method: "GET", path: "/api/internal/session-search?fromBotId=bot-a&q=hi&until=bogus", auth: AUTH,
    })).toEqual({ status: 400, body: { error: "until must be a date, or a span like 24h, 3d, today, yesterday" } });

    expect(await callRoute(handler, {
      method: "GET", path: "/api/internal/session-search?fromBotId=bot-a", auth: AUTH,
    })).toEqual({ status: 400, body: { error: "q or since is required" } });

    expect(await callRoute(handler, {
      method: "GET", path: "/api/internal/session-search?fromBotId=bot-a&q=hi&scope=bogus", auth: AUTH,
    })).toEqual({ status: 400, body: { error: "scope must be all, conversations, memory, or team" } });

    const res = await callRoute(handler, {
      method: "GET", path: "/api/internal/session-search?fromBotId=bot-a&q=roadmap&limit=99", auth: AUTH,
    });
    expect(recallSpy).toHaveBeenCalledWith("roadmap", ["t-room", "t-other"], 25, undefined);
    expect(memorySpy).toHaveBeenCalledWith("bot-a", "roadmap", 25);
    expect(res).toEqual({
      status: 200,
      body: {
        hits: [{
          threadId: "t-other",
          messageId: "m-2",
          at: 100,
          role: "assistant",
          text: "Found note",
          task: "Quarterly review",
          current: false,
          crossed: true,
        }],
        memoryHits: [{ file: "notes.md", snippet: "match" }],
        teamHits: [{ key: "team-hit" }],
      },
    });
    expect(activities).toHaveLength(1);
    expect(activities[0]?.roomThreadId).toBe("t-room");

    const threadsRes = await callRoute(createInternalSessionHistoryRoutes(buildDeps({
      reachThreadsImpl: ((input: Parameters<NonNullable<InternalSessionHistoryDeps["reachThreadsImpl"]>>[0]) => ({
        threadCount: input.threads.length,
      })) as never,
    }).deps), {
      method: "GET", path: "/api/internal/session-search?fromBotId=bot-a&scope=threads&q=rev", auth: AUTH,
    });
    expect(threadsRes).toEqual({ status: 200, body: { threadCount: 1 } });

    const memRes = await callRoute(handler, {
      method: "GET", path: "/api/internal/session-search?fromBotId=bot-a&scope=memory&q=roadmap", auth: AUTH,
    });
    expect(memRes).toEqual({
      status: 200,
      body: { hits: [], memoryHits: [{ file: "notes.md", snippet: "match" }], teamHits: [] },
    });
  });

  it("handles validation, isolation, truncation, and crossing disclosure in /api/internal/session-read", async () => {
    const longText = "x".repeat(SESSION_READ_MAX_CHARS + 50);
    const readSpy = vi.fn((threadId: string, messageId: string) => ({
      threadId,
      messageId,
      at: 55,
      role: "user",
      text: messageId === "m-long" ? longText : "short reply",
    }));
    const { deps, activities } = buildDeps({
      fromThreadId: "t-room",
      connectorThread: (botId, threadId) => (botId === BOT.id && threadId === "t-room" ? {} : null),
      groupByThread: (threadId) => (threadId === "t-room" ? { name: "Standup" } : undefined),
      readMessageTextImpl: readSpy,
    });
    const handler = createInternalSessionHistoryRoutes(deps);

    expect(await callRoute(handler, {
      method: "GET", path: "/api/internal/session-read?fromBotId=bot-a&threadId=t-other", auth: AUTH,
    })).toEqual({ status: 400, body: { error: "threadId and messageId are required" } });

    expect(await callRoute(handler, {
      method: "GET", path: "/api/internal/session-read?fromBotId=bot-a&threadId=t-foreign&messageId=m-1", auth: AUTH,
    })).toEqual({ status: 404, body: { error: "no such message in your conversations" } });
    expect(readSpy).not.toHaveBeenCalled();

    const truncated = await callRoute(handler, {
      method: "GET", path: "/api/internal/session-read?fromBotId=bot-a&threadId=t-other&messageId=m-long", auth: AUTH,
    });
    expect(truncated).toEqual({
      status: 200,
      body: {
        threadId: "t-other",
        messageId: "m-long",
        at: 55,
        role: "user",
        crossed: true,
        text: `${"x".repeat(SESSION_READ_MAX_CHARS)}…`,
        task: "Quarterly review",
      },
    });
    expect(activities).toHaveLength(1);
    expect(activities[0]?.roomThreadId).toBe("t-room");
  });
});
