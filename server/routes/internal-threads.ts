import type { ArchiveCommit } from "../host/archive-read.ts";
import { chiefTidies } from "../chief-of-staff.ts";
import type { Coordinator, HandoffView } from "../coordinator.ts";
import { mainThread, mainThreadChoicePatch } from "../main-thread.ts";
import { reachablePeers } from "../peer-roster.ts";
import { isProjectEmoji, threadTitleFrom, type BotRecord, type GroupRecord, type Store, type TaskRecord } from "../store.ts";
import { PASS, type RouteHandler } from "./table.ts";
import { closeRoomThreadAtTurnEnd, closeRoomThreadNow } from "../room-thread-close.ts";
import { conversationLanguage, serverLine } from "../server-lines.ts";
import { WAIT_THREAD_ENDED_REASON } from "../host/archived-waits.ts";
import { recentlySettledFor } from "../assignment-recent.ts";

const THREADS_PAGE = 100;

type ThreadState = "running" | "waiting-on-you" | "queued" | "idle" | "closed";

interface ThreadRow {
  threadId: string; botId: string; botName: string; title: string;
  state: ThreadState;
  unread: boolean; openedAt: number; delegationId?: string; own: boolean;
  /** Why a queued handoff hasn't started (host/queued-reason.ts). */
  waiting?: string;
  openedBy?: string;
  /** The person's sidebar no longer shows it. */
  archived?: true;
  /** A thread of a room, listed for its `group_id`; `pinned`: the person keeps it above the room's list. */
  room?: true;
  pinned?: true;
}

/** Only dispatch inside the internal capability gate: `from` and `fromThreadId` come from the caller's capability. */
export function createInternalThreadRoutes(deps: {
  store: Pick<Store, "bot" | "bots" | "tasks" | "taskByThread" | "appendMessage" | "patchTask" | "setTaskClosedBy" | "renameTask" | "patchBot" | "group" | "groupTasks" | "groupByThread" | "groupTaskByThread" | "patchGroupTask" | "createProject">;
  coordinator: Pick<Coordinator, "threadActivity" | "awaitingAnswer" | "activeDirect" | "releaseParkedIn" | "requestedFrom">;
  from: BotRecord;
  fromThreadId: string;
  prepareArchiveRead?(threadId: string, closeLine?: string): ArchiveCommit | undefined;
  ownsThread(botId: string, threadId: string): boolean;
  /** Whether the room's audience reaches this bot at all; a room it cannot read is not one it may list or close. */
  roomFeedsBot(group: GroupRecord, bot: BotRecord): boolean;
  /** Whether the room's live work reaches this thread now: a turn operation or an open coordinator handoff, as a room's
   * threads are reported to the app (server/index.ts publicGroupState). Left out, the stored task's own marks stand. */
  roomThreadWorking?(groupId: string, threadId: string): boolean;
  /** Whether this turn may reach a room thread at all: a guest-driven turn, or one outside the lineage, may not. */
  roomThreadReach?(threadId: string): boolean;
  /** The bot's threads that may be its main thread (server/index.ts mainThreadTasks), as the person's own choice uses. */
  mainThreadTasks(botId: string): TaskRecord[];
  /** The bot's current main thread, which stays outside folders. */
  mainThreadId?(botId: string): string | undefined;
  /** A turn that may use the lent Mac sees only owner-only conversations: a title is words too. */
  shown(threadId: string): boolean;
  /** The same answer for one pass over many threads made without a pause: what does not depend on the thread (may this
   * turn use the lent computer) is worked out once for the pass, not once per thread. Never kept past the pass. */
  shownIn?(): (threadId: string) => boolean;
  /** Made ahead of a blank chat's first message and still empty (server/prepared-threads.ts): no bot sees it. */
  prepared?(threadId: string): boolean;
  threadBusy(botId: string, threadId: string): boolean;
  queuedThreadPosition(botId: string, threadId: string): number | null;
  /** `showTitle`: the caller is the receiver, so its own busy threads it may see can be named. */
  queuedReason(node: HandoffView, showTitle?: (threadId: string) => boolean): string;
  /** The caller's body, read only while its turn still holds the capability. */
  readBody(): Promise<unknown>;
}): RouteHandler {
  const { store, coordinator, from, fromThreadId } = deps;
  const prepared = deps.prepared ?? (() => false);
  const shownOne = (threadId: string) => !prepared(threadId) && deps.shown(threadId);
  const shownNow = () => { const shown = deps.shownIn?.() ?? deps.shown; return (threadId: string) => !prepared(threadId) && shown(threadId); };
  return async ({ res, url, path, method, json }) => {
    // list_threads: the caller's own threads plus, on reachable peers, only threads it opened; a peer's other threads are its own business.
    if (method === "GET" && path === "/api/internal/threads") {
      if (!deps.ownsThread(from.id, fromThreadId)) {
        return json(res, 403, { error: "source conversation does not belong to sender" });
      }
      const askedPage = Number(url.searchParams.get("page"));
      const page = Number.isSafeInteger(askedPage) && askedPage > 0 ? askedPage : 1;
      const start = (page - 1) * THREADS_PAGE;
      const groupId = url.searchParams.get("groupId")?.trim() ?? "";
      if (groupId) {
        const room = store.group(groupId);
        if (!room || room.dm || !room.memberIds.includes(from.id) || !deps.roomFeedsBot(room, from)) {
          return json(res, 404, { error: "no such room — call list_rooms and copy the exact id from the result" });
        }
        const shown = shownNow();
        const reach = deps.roomThreadReach ?? (() => true);
        const rows = store.groupTasks(room.id).filter((task) => reach(task.threadId) && shown(task.threadId))
          .sort((a, b) => (b.lastThreadOrderAt ?? b.updatedAt ?? b.createdAt) - (a.lastThreadOrderAt ?? a.updatedAt ?? a.createdAt));
        const threads = rows.slice(start, start + THREADS_PAGE).map((task): ThreadRow => {
          const opener = task.openedByBotId && task.openedByBotId !== from.id ? store.bot(task.openedByBotId) : undefined;
          const working = deps.roomThreadWorking ? deps.roomThreadWorking(room.id, task.threadId) : Boolean(task.working || task.busyBotId);
          return {
            threadId: task.threadId, botId: from.id, botName: room.name, title: task.title, room: true, own: task.openedByBotId === from.id,
            state: task.closedAt === undefined && task.activity === "waiting-on-you" ? "waiting-on-you"
              : working ? "running"
              : task.closedAt !== undefined ? "closed" : "idle",
            unread: task.unread === true, openedAt: task.lastThreadOrderAt ?? task.updatedAt ?? task.createdAt,
            ...(opener ? { openedBy: opener.name } : {}), ...(task.archivedAt !== undefined ? { archived: true } : {}), ...(task.pinned === true ? { pinned: true } : {}),
          };
        });
        return json(res, 200, { threads, total: rows.length, page, pageSize: THREADS_PAGE, recentlySettled: [] });
      }
      const visible: { bot: BotRecord; task: TaskRecord; openedAt: number; openedBy?: string }[] = [];
      const shown = shownNow();
      const peers = reachablePeers(store.bots, from);
      const readableBots = new Set([from.id, ...peers.map((peer) => peer.id)]);
      const recentlySettled = recentlySettledFor(coordinator, fromThreadId, from.id,
        (botId) => store.bot(botId)?.name, (assignment) => readableBots.has(assignment.assignee.botId) && shown(assignment.assignee.destination.threadId));
      for (const task of store.tasks(from.id)) {
        if (shown(task.threadId)) visible.push({ bot: from, task, openedAt: task.openedBy?.at ?? task.createdAt });
      }
      for (const peer of peers) {
        for (const task of store.tasks(peer.id)) {
          const opener = task.openedBy;
          if (!opener || !shown(task.threadId)) continue;
          const mine = opener.botId === from.id;
          if (!mine && !chiefTidies(from, task, store.bot(opener.botId), peer)) continue;
          visible.push({ bot: peer, task, openedAt: opener.at, ...(mine ? {} : { openedBy: opener.name }) });
        }
      }
      visible.sort((a, b) => b.openedAt - a.openedAt);
      const selected = visible.slice(start, start + THREADS_PAGE);
      if (selected.length === 0) return json(res, 200, { threads: [], total: visible.length, page, pageSize: THREADS_PAGE, recentlySettled });
      const pageThreads = new Map<string, Set<string>>();
      for (const { bot, task } of selected) {
        let bots = pageThreads.get(task.threadId);
        if (!bots) { bots = new Set(); pageThreads.set(task.threadId, bots); }
        bots.add(bot.id);
      }
      const activity = coordinator.threadActivity(pageThreads);
      const threads = selected.map(({ bot, task, openedAt, openedBy }): ThreadRow => {
        const state: ThreadState = (!task.closedBy && task.activity === "waiting-on-you") || activity.awaitingAnswer.has(task.threadId) ? "waiting-on-you"
          : deps.threadBusy(bot.id, task.threadId) ? "running"
          : deps.queuedThreadPosition(bot.id, task.threadId) !== null || activity.activeDirect.has(task.threadId) ? "queued"
          : task.closedBy ? "closed" : "idle";
        const node = state === "queued" ? activity.queued.get(task.threadId)?.get(bot.id) : undefined;
        return {
          threadId: task.threadId, botId: bot.id, botName: bot.name, title: task.title,
          state, unread: task.unread === true, openedAt, delegationId: task.openedBy?.delegationId,
          own: bot.id === from.id, ...(node ? { waiting: deps.queuedReason(node, bot.id === from.id ? shown : undefined), delegationId: node.id } : {}),
          ...(openedBy !== undefined ? { openedBy } : {}), ...(task.archivedAt !== undefined ? { archived: true } : {}),
        };
      });
      return json(res, 200, { threads, total: visible.length, page, pageSize: THREADS_PAGE, recentlySettled });
    }
    // rename_thread names only the conversation the turn speaks in. A room's thread is the room's, except for the bot that
    // opened it there; an automation's chat keeps the name its runs find it by.
    if (method === "POST" && path === "/api/internal/thread-title") {
      const room = store.groupByThread(fromThreadId);
      const roomTask = room && !room.dm ? store.groupTaskByThread(room.id, fromThreadId) : undefined;
      const goneFromRoom = roomTask?.openedByBotId === from.id && !room!.memberIds.includes(from.id);
      if (goneFromRoom) return json(res, 404, { error: "this room thread is gone, or you are no longer in its room" });
      if (!deps.ownsThread(from.id, fromThreadId)) {
        return json(res, 403, { error: "source conversation does not belong to sender" });
      }
      const body = await deps.readBody() as { title?: unknown } | null;
      const title = typeof body?.title === "string" ? body.title.replace(/\s+/g, " ").trim() : "";
      if (!title) return json(res, 400, { error: "rename_thread needs a title: one short line" });
      if (room && !room.dm) {
        if (!roomTask || !room.memberIds.includes(from.id)) return json(res, 404, { error: "this room thread is gone, or you are no longer in its room" });
        if (roomTask.openedByBotId !== from.id) {
          return json(res, 403, { error: `#${roomTask.title} keeps its name: only the bot that opened a room thread may rename it, and the person can rename it in the room` });
        }
        const previous = roomTask.title;
        const renamed = store.patchGroupTask(room.id, fromThreadId, { title: threadTitleFrom(title) });
        if (!renamed) return json(res, 404, { error: "this room thread is gone" });
        return json(res, 200, { renamed: true, title: renamed.title, previous });
      }
      const task = store.taskByThread(from.id, fromThreadId);
      if (!task) return json(res, 404, { error: "this conversation is not one of your own threads" });
      if (task.routineRunId || task.title.endsWith(" · Results")) {
        return json(res, 409, { error: `#${task.title} holds an automation's results and keeps its name` });
      }
      const previous = task.title;
      const renamed = store.renameTask(from.id, fromThreadId, threadTitleFrom(title));
      if (!renamed) return json(res, 404, { error: "this conversation is not one of your own threads" });
      return json(res, 200, { renamed: true, title: renamed.title, previous });
    }
    // set_main_thread: a bot sets or clears its own main thread, as the person's "Set as main thread" does, under the same
    // rule (an open conversation, never an automation run or an archived one). Never a teammate's.
    if (method === "POST" && path === "/api/internal/main-thread") {
      if (!deps.ownsThread(from.id, fromThreadId)) {
        return json(res, 403, { error: "source conversation does not belong to sender" });
      }
      const body = await deps.readBody() as { mainThreadId?: unknown; clear?: unknown } | null;
      if (body?.clear === true) {
        store.patchBot(from.id, mainThreadChoicePatch([], null)!);
        return json(res, 200, { cleared: true });
      }
      const threadId = typeof body?.mainThreadId === "string" && body.mainThreadId.trim() ? body.mainThreadId.trim() : fromThreadId;
      const task = store.taskByThread(from.id, threadId);
      if (!task || !shownOne(threadId)) {
        return json(res, 404, { error: "that is not one of your own threads (a room's thread or a teammate's cannot be your main thread) — call list_threads" });
      }
      const choice = mainThreadChoicePatch(deps.mainThreadTasks(from.id), threadId);
      if (!choice) {
        const why = task.routineRunId ? "it holds an automation run" : task.archivedAt !== undefined ? "it is archived" : "it is not one of your conversations that can be main";
        return json(res, 409, { error: `#${task.title} cannot be your main thread: ${why}` });
      }
      store.patchBot(from.id, choice);
      if (task.projectId) store.patchTask(from.id, threadId, { projectId: undefined });
      return json(res, 200, { threadId, title: task.title });
    }
    // chat_folders: a bot lists and creates its own sidebar folders and moves its own threads, under the person's rules.
    if ((method === "GET" && path === "/api/internal/folders") || (method === "POST" && (path === "/api/internal/folders" || path === "/api/internal/folders/move"))) {
      if (!deps.ownsThread(from.id, fromThreadId)) {
        return json(res, 403, { error: "source conversation does not belong to sender" });
      }
      const mainId = () => (deps.mainThreadId ? deps.mainThreadId(from.id) : mainThread(deps.mainThreadTasks(from.id), store.bot(from.id)?.mainThreadChoice));
      if (method === "GET") {
        const folders = store.bot(from.id)?.projects ?? [];
        const main = mainId();
        const shown = shownNow(), own = store.tasks(from.id).filter((one) => one.projectId && one.threadId !== main && shown(one.threadId));
        return json(res, 200, {
          folders: folders.map((folder) => ({
            ...folder, threads: own.filter((one) => one.projectId === folder.id).map((one) => ({ threadId: one.threadId, title: one.title })),
          })),
        });
      }
      const body = await deps.readBody() as Record<string, unknown> | null;
      // Read after the body: the person may have added or removed a folder meanwhile.
      const folders = store.bot(from.id)?.projects ?? [];
      const sameName = (name: string) => folders.filter((folder) => folder.name.toLowerCase() === name.toLowerCase());
      if (path === "/api/internal/folders") {
        const name = typeof body?.name === "string" ? body.name.trim() : "";
        if (!name || name.length > 80) return json(res, 400, { error: "the folder needs a name of 1 to 80 characters" });
        if (body?.emoji != null && !isProjectEmoji(body.emoji)) return json(res, 400, { error: "emoji must be a single emoji, or left out" });
        const existing = sameName(name)[0];
        if (existing) return json(res, 200, { folder: existing, existed: true });
        const folder = store.createProject(from.id, name, isProjectEmoji(body?.emoji) ? body.emoji : undefined);
        if (!folder) return json(res, 404, { error: "your bot is gone" });
        return json(res, 200, { folder });
      }
      if (body?.moveThreadId != null && typeof body.moveThreadId !== "string") return json(res, 400, { error: "thread_id must be a thread id from list_threads, or left out for this thread" });
      if (typeof body?.folder !== "string") return json(res, 400, { error: "folder must be a folder name or id, or \"\" to take the thread out of its folder" });
      const threadId = typeof body.moveThreadId === "string" && body.moveThreadId.trim() ? body.moveThreadId.trim() : fromThreadId;
      const task = store.taskByThread(from.id, threadId);
      if (!task || !shownOne(threadId)) {
        return json(res, 404, { error: "that is not one of your own threads (a room's thread or a teammate's stays where it is) — call list_threads" });
      }
      const wanted = body.folder.trim();
      const byId = folders.find((folder) => folder.id === wanted);
      const named = byId ? [byId] : wanted ? sameName(wanted) : [];
      if (wanted && named.length === 0) return json(res, 404, { error: `you have no folder named "${wanted}" — create it first, or call chat_folders with action list` });
      if (named.length > 1) return json(res, 409, { error: `you have ${named.length} folders named "${wanted}" — use the folder id from chat_folders list` });
      const folder = named[0];
      if (folder && threadId === mainId()) {
        return json(res, 409, { error: `#${task.title} is your main thread and stays outside folders` });
      }
      if (!store.patchTask(from.id, threadId, { projectId: folder?.id })) return json(res, 404, { error: "that thread is gone" });
      return json(res, 200, { threadId, title: task.title, folder: folder ?? null });
    }
    // close_thread folds a thread, never deletes it (a person's confirmed action), and never while it runs.
    const closeMatch = method === "POST" ? path.match(/^\/api\/internal\/threads\/([\w-]+)\/close$/) : null;
    if (!closeMatch) return PASS;
    if (!deps.ownsThread(from.id, fromThreadId)) {
      return json(res, 403, { error: "source conversation does not belong to sender" });
    }
    const threadId = closeMatch[1]!;
    function prepareRead(closeLine: string) {
      if (!closeLine) return undefined;
      try {
        return deps.prepareArchiveRead?.(threadId, closeLine);
      } catch {
        console.warn("Skipping automatic archive read: preparation failed");
        return undefined;
      }
    }
    function archive(write: (patch: { archivedAt: number; archiveReadId?: string }) => unknown, at: number, read?: ArchiveCommit) {
      if (write({ archivedAt: at, ...(read && { archiveReadId: read.archiveReadId }) })) read?.();
    }
    const closeBody = await deps.readBody() as { archive?: unknown } | null;
    if (closeBody?.archive !== undefined && typeof closeBody.archive !== "boolean") return json(res, 400, { error: "archive must be true or false, or left out" });
    const archiveAsked = closeBody?.archive === true;
    const room = store.groupByThread(threadId);
    if (room && !room.dm) {
      const task = store.groupTaskByThread(room.id, threadId);
      if (!task || !room.memberIds.includes(from.id) || !deps.roomFeedsBot(room, from) || !shownOne(threadId) || (deps.roomThreadReach && !deps.roomThreadReach(threadId))) {
        return json(res, 404, { error: "this room thread is gone, or you are no longer in its room" });
      }
      if (threadId === fromThreadId) {
        if (archiveAsked) return json(res, 400, { error: "you cannot archive the room thread you are speaking in — finish your turn instead" });
        if (task.closedAt === undefined) closeRoomThreadAtTurnEnd(threadId, from);
        return json(res, 200, { closed: true, room: true, threadId, title: task.title, ...(task.closedAt !== undefined ? { alreadyClosed: true } : {}) });
      }
      // Security invariant: only the bot recorded as the opener may close a room thread. A thread with no `openedByBotId`
      // is the person's, whatever a bot posted into it first: a person's empty thread and a bot's first post are one
      // thread's whole history, and no record says which of them made it.
      const openerId = task.openedByBotId;
      const opener = openerId ? store.bot(openerId) : undefined;
      if (openerId !== from.id && !(opener && chiefTidies(from, { openedBy: { botId: opener.id, name: opener.name, at: task.createdAt } }, opener, opener))) {
        return json(res, 403, { error: openerId === undefined
          ? "that room thread is the person's — only the bot that opened a room thread, or a Chief of Staff over one a bot opened, may close it"
          : "that room thread is not yours to close — only the bot that opened it, or a Chief of Staff, can" });
      }
      if ((deps.roomThreadWorking ? deps.roomThreadWorking(room.id, threadId) : Boolean(task.working || task.busyBotId)) || task.activity === "waiting-on-you") {
        return json(res, 409, { error: `#${task.title} is still working — wait for it to finish, or the person can stop it from the app` });
      }
      const archiveNow = archiveAsked && task.archivedAt === undefined && task.pinned !== true;
      const archived = () => ({
        archived: archiveNow || store.groupTaskByThread(room.id, threadId)?.archivedAt !== undefined,
        ...(archiveNow ? { archivedNow: true } : {}), ...(archiveAsked && task.pinned === true ? { pinned: true } : {}),
      });
      if (task.closedAt !== undefined) {
        if (archiveNow) archive(patch => store.patchGroupTask(room.id, threadId, patch), Date.now());
        return json(res, 200, { closed: true, room: true, closedNow: true, alreadyClosed: true, threadId, title: task.title, ...archived() });
      }
      const closeLine = store.appendMessage(threadId, {
        role: "bot",
        kind: "activity",
        from: { botId: from.id, name: from.name, color: from.color },
        tool: { name: serverLine(conversationLanguage(threadId), "server.teammates.closedBy", { bot: from.name }), ok: true },
      });
      const read = archiveNow ? prepareRead(closeLine.id) : undefined;
      closeRoomThreadNow(store, room.id, threadId, { kind: "bot", id: from.id, name: from.name });
      if (archiveNow) archive(patch => store.patchGroupTask(room.id, threadId, patch), Date.now(), read);
      return json(res, 200, { closed: true, room: true, closedNow: true, threadId, title: task.title, ...archived() });
    }
    const owner = [from, ...reachablePeers(store.bots, from)].find((bot) => store.taskByThread(bot.id, threadId));
    const task = owner ? store.taskByThread(owner.id, threadId) : undefined;
    if (!owner || !task || !shownOne(threadId)) return json(res, 404, { error: "no such thread — call list_threads for the ones you can see" });
    if (owner.id !== from.id && task.openedBy?.botId !== from.id && !chiefTidies(from, task, task.openedBy ? store.bot(task.openedBy.botId) : undefined, owner)) {
      return json(res, 403, { error: "that thread is not yours to close — only the bot that opened it, its own bot, or (for a thread a bot opened) a Chief of Staff can" });
    }
    if (threadId === fromThreadId) return json(res, 400, { error: "you cannot close the thread you are speaking in — finish your turn instead" });
    const otherWork = deps.threadBusy(owner.id, threadId) || deps.queuedThreadPosition(owner.id, threadId) !== null || coordinator.activeDirect(threadId, true);
    if (!otherWork) coordinator.releaseParkedIn(threadId, WAIT_THREAD_ENDED_REASON);
    if (coordinator.awaitingAnswer(threadId)) {
      return json(res, 409, { error: `#${task.title} is waiting on the person's answer to its question — it continues once they reply there, so leave it open` });
    }
    if (otherWork || coordinator.activeDirect(threadId)) {
      return json(res, 409, { error: `#${task.title} is still running — wait for it to finish (list_threads), or the person can stop it from the app` });
    }
    // A pinned thread is one the person keeps at hand, so archive leaves it where it is.
    const archiveNow = archiveAsked && task.archivedAt === undefined && task.pinned !== true;
    const archived = () => ({ archived: archiveNow || store.taskByThread(owner.id, threadId)?.archivedAt !== undefined, ...(archiveNow ? { archivedNow: true } : {}), ...(archiveAsked && task.pinned === true ? { pinned: true } : {}) });
    if (task.closedBy) {
      if (archiveNow) archive(patch => store.patchTask(owner.id, threadId, patch), Date.now());
      return json(res, 200, { closed: true, alreadyClosed: true, threadId, title: task.title, botName: owner.name, closedBy: task.closedBy.name, ...archived() });
    }
    const closeLine = store.appendMessage(threadId, {
      role: "bot",
      kind: "activity",
      from: { botId: from.id, name: from.name, color: from.color },
      tool: { name: serverLine(conversationLanguage(threadId), "server.teammates.closedBy", { bot: from.name }), ok: true },
    });
    const closedAt = Date.now();
    store.setTaskClosedBy(owner.id, threadId, { botId: from.id, name: from.name, at: closedAt });
    if (archiveNow) archive(patch => store.patchTask(owner.id, threadId, patch), closedAt, prepareRead(closeLine.id));
    return json(res, 200, { closed: true, threadId, title: task.title, botName: owner.name, ...archived() });
  };
}
