import { readMessageText, recallMessages, recentMessages } from "../message-db.ts";
import { claimRecallCrossings, recallCrossingLabel } from "../recall-disclosure.ts";
import { parseSince, parseUntil } from "../recent-work.ts";
import type { BotRecord } from "../store.ts";
import type { TeamMemory } from "../team-memory.ts";
import { reachThreads } from "../thread-notes.ts";
import { searchMemoryFiles } from "../workspace.ts";
import { PASS, type RouteHandler } from "./pass.ts";

export const SESSION_READ_MAX_CHARS = 8_000;

export type SessionHistoryBot = Pick<BotRecord, "id" | "name" | "color" | "memoryEnabled" | "section">;
export interface SessionHistoryRoom {
  name: string;
  tasks?: readonly { threadId: string; title?: string }[];
}

export interface InternalSessionHistoryDeps<TBot extends SessionHistoryBot = SessionHistoryBot> {
  fromThreadId: string;
  bot(id: string): TBot | null | undefined;
  connectorThread(botId: string, threadId: string): unknown;
  groupByThread(threadId: string): unknown;
  taskByThread(botId: string, threadId: string): { title: string; createdAt: number; updatedAt?: number } | undefined;
  activePath(threadId: string): ReturnType<Parameters<typeof reachThreads>[0]["messages"]>;
  recallThreads(bot: TBot): { roomByThread: ReadonlyMap<string, SessionHistoryRoom>; ownThreads: string[] };
  memoryIds(botId: string, threadId: string): readonly string[];
  teamMemory: Pick<TeamMemory, "scopedRecall" | "search">;
  threadLanguage(threadId: string): Parameters<typeof recallCrossingLabel>[2];
  appendRecallActivity(roomThreadId: string, bot: TBot, label: string): void;
  now?: () => number;
  reachThreadsImpl?: typeof reachThreads;
  recallMessagesImpl?: typeof recallMessages;
  recentMessagesImpl?: typeof recentMessages;
  readMessageTextImpl?: typeof readMessageText;
  searchMemoryFilesImpl?: typeof searchMemoryFiles;
  claimRecallCrossingsImpl?: typeof claimRecallCrossings;
}

/** Searches and reads past messages scoped to the calling bot's reachable threads and memory layers. */
export function createInternalSessionHistoryRoutes<TBot extends SessionHistoryBot = SessionHistoryBot>(
  deps: InternalSessionHistoryDeps<TBot>,
): RouteHandler {
  const {
    fromThreadId,
    bot: getBot,
    connectorThread,
    groupByThread,
    taskByThread,
    activePath,
    recallThreads,
    memoryIds,
    teamMemory,
    threadLanguage,
    appendRecallActivity,
    now = Date.now,
    reachThreadsImpl = reachThreads,
    recallMessagesImpl = recallMessages,
    recentMessagesImpl = recentMessages,
    readMessageTextImpl = readMessageText,
    searchMemoryFilesImpl = searchMemoryFiles,
    claimRecallCrossingsImpl = claimRecallCrossings,
  } = deps;

  const discloseRecall = (bot: TBot, roomThreadId: string, sourceThreadIds: readonly string[]): void => {
    const crossing = claimRecallCrossingsImpl(roomThreadId, sourceThreadIds);
    if (!crossing.count) return;
    appendRecallActivity(roomThreadId, bot, recallCrossingLabel(bot.name, crossing.count, threadLanguage(roomThreadId)));
  };

  const resolveSender = (url: URL): { bot: TBot } | { status: number; error: string } => {
    const fromBotId = String(url.searchParams.get("fromBotId") ?? "");
    const from = getBot(fromBotId);
    if (!from) return { status: 403, error: "unknown sender" };
    if (!connectorThread(from.id, fromThreadId)) {
      return { status: 403, error: "source conversation does not belong to sender" };
    }
    return { bot: from };
  };

  return async ({ res, url, path, method, json }) => {
    // session_search searches the calling bot's own threads only: search across bots would be an isolation change.
    if (method === "GET" && path === "/api/internal/session-search") {
      const sender = resolveSender(url);
      if ("error" in sender) return json(res, sender.status, { error: sender.error });
      const from = sender.bot;
      const q = String(url.searchParams.get("q") ?? "").trim();
      if (url.searchParams.get("scope") === "threads") {
        const reached = reachThreadsImpl({
          botId: from.id,
          current: fromThreadId,
          query: q,
          threadId: url.searchParams.get("threadId") ?? undefined,
          before: url.searchParams.get("before") ?? undefined,
          limit: Number(url.searchParams.get("limit")) || undefined,
          notes: from.memoryEnabled !== false,
          messages: (threadId) => activePath(threadId),
          threads: recallThreads(from).ownThreads.flatMap((id) => {
            const task = taskByThread(from.id, id);
            return task ? [{ threadId: id, title: task.title, createdAt: task.createdAt, updatedAt: task.updatedAt }] : [];
          }),
        });
        return json(res, 200, reached);
      }
      const timestamp = now();
      const sinceRaw = url.searchParams.get("since");
      const untilRaw = url.searchParams.get("until");
      const since = sinceRaw ? parseSince(sinceRaw, timestamp) : null;
      const until = untilRaw ? parseUntil(untilRaw, timestamp) : null;
      if (sinceRaw && since === null) return json(res, 400, { error: "since must be a date, or a span like 24h, 3d, today, yesterday" });
      if (untilRaw && until === null) return json(res, 400, { error: "until must be a date, or a span like 24h, 3d, today, yesterday" });
      if (!q && since === null) return json(res, 400, { error: "q or since is required" });
      const range = since !== null || until !== null
        ? { ...(since !== null ? { since } : {}), ...(until !== null ? { until } : {}) }
        : undefined;
      const rawLimit = Number(url.searchParams.get("limit"));
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.trunc(rawLimit), 25) : 12;
      const scope = url.searchParams.get("scope") ?? "all";
      if (scope !== "all" && scope !== "conversations" && scope !== "memory" && scope !== "team") {
        return json(res, 400, { error: "scope must be all, conversations, memory, or team" });
      }
      const memoryHits = scope === "conversations" || scope === "team" || !q || from.memoryEnabled === false
        ? []
        : memoryIds(from.id, fromThreadId).flatMap((id) => searchMemoryFilesImpl(id, q, limit)).slice(0, limit);
      if (scope === "memory" || scope === "team") {
        return json(res, 200, teamMemory.scopedRecall(scope, from.memoryEnabled !== false, memoryHits, from.section, q, limit, range));
      }
      const { roomByThread, ownThreads } = recallThreads(from);
      const inRoom = Boolean(groupByThread(fromThreadId));
      const found = q ? recallMessagesImpl(q, ownThreads, limit, range) : recentMessagesImpl(ownThreads, range ?? {}, limit);
      const hits = found.map((hit) => {
        const room = roomByThread.get(hit.threadId);
        return {
          ...hit,
          task: room
            ? (room.tasks ?? []).find((task) => task.threadId === hit.threadId)?.title
            : taskByThread(from.id, hit.threadId)?.title,
          ...(room ? { room: room.name } : {}),
          current: hit.threadId === fromThreadId,
          crossed: inRoom && !room && hit.threadId !== fromThreadId,
        };
      });
      if (inRoom) {
        discloseRecall(from, fromThreadId, hits.filter((hit) => hit.crossed).map((hit) => hit.threadId));
      }
      return json(res, 200, {
        hits,
        memoryHits,
        teamHits: scope === "conversations" || from.memoryEnabled === false ? [] : teamMemory.search(from.section, q, limit, range),
      });
    }

    // Reading one message: an id from another bot's thread reads as missing, not forbidden, so the id space leaks nothing.
    if (method === "GET" && path === "/api/internal/session-read") {
      const sender = resolveSender(url);
      if ("error" in sender) return json(res, sender.status, { error: sender.error });
      const from = sender.bot;
      const threadId = String(url.searchParams.get("threadId") ?? "").trim();
      const messageId = String(url.searchParams.get("messageId") ?? "").trim();
      if (!threadId || !messageId) return json(res, 400, { error: "threadId and messageId are required" });
      const recall = recallThreads(from);
      const own = recall.ownThreads.includes(threadId);
      const message = own ? readMessageTextImpl(threadId, messageId) : null;
      if (!message) return json(res, 404, { error: "no such message in your conversations" });
      const readInRoom = Boolean(groupByThread(fromThreadId));
      const readCrossed = readInRoom && threadId !== fromThreadId && !recall.roomByThread.has(threadId);
      if (readCrossed) discloseRecall(from, fromThreadId, [threadId]);
      return json(res, 200, {
        ...message,
        crossed: readCrossed,
        text: message.text.length > SESSION_READ_MAX_CHARS ? `${message.text.slice(0, SESSION_READ_MAX_CHARS)}…` : message.text,
        task: taskByThread(from.id, threadId)?.title,
      });
    }

    return PASS;
  };
}
