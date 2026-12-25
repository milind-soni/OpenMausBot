// Under the inbox's lines: what else is going on, each opening where it is. What a team's person has to fix, and the
// conversations at work, with the pin that keeps them open in the sidebar.
import { Pin, PinOff } from "lucide-react";
import type { InboxView } from "../../../shared/inbox";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { WorkStatus } from "@/lib/room-work";
import { roomFeedEnabled } from "@/lib/feature-flags";
import { roomFeedShows } from "@/lib/room-feed";
import { type AppState } from "@/state/store";
import { sameJson } from "@/state/same-json";
import { useStoreSelector } from "@/state/store-select";
import { useTeamPeople } from "@/state/team-people";
import { AttentionThreadRows, crossBotAttentionThreads, roomThreadActivity, type AttentionThread, type BotFace, type OpenThread } from "../SidebarBotActivity";
import { groupDisplayName } from "@/lib/group-name";
import { threadRowCloser } from "@/lib/room-thread-close";
import { NeedsYouLine } from "../TeamOwner";
import { setAttentionPinned, useAttentionPinned } from "./attention-pinned";
import { closeInbox } from "@/state/inbox";
import { NEEDS_YOU_CARD, needsYouPulse } from "./InboxGroups";
import { inboxFixes } from "./inbox-view";
import { useInboxJump } from "./use-inbox-actions";
import { matchesThreadFilter, type ThreadFilter } from "./thread-filter";

/** The conversations this list shows: the work in progress — at work, waiting on a teammate or on the person, or
 * finished but still unread. A conversation the person has read leaves for the finished list below, so the two lists
 * never show the same thread. */
export function inboxAttentionEntries(state: Pick<AppState, "bots" | "pendingQueued" | "groups">, view: InboxView | null): AttentionThread[] {
  const rows = view?.rows ?? [];
  const asked = new Set(rows.filter((row) => row.tab === "needs-you").map((row) => row.origin?.threadId));
  const read = readNewsThreads(view);
  const unreadNews = unreadNewsThreads(view);
  const atWork = (task: { busy?: boolean; activity?: string; queued?: boolean }) => task.busy === true || task.activity === "working" || task.queued === true;
  // A conversation counts as read once the person opened it, or read the news line that stands for it; a line still
  // unread keeps the conversation here even when the chat's own flag says otherwise.
  const inProgress = (task: AttentionThread["task"]) => atWork(task) || task.activity === "waiting-on-you" || task.waitingForTeammates === true
    || (task.unread === true && !read.has(task.threadId)) || unreadNews.has(task.threadId);
  const entries = crossBotAttentionThreads(state.bots, state.pendingQueued, undefined, state.groups)
    .filter((entry) => !asked.has(entry.task.threadId) && inProgress(entry.task));
  // The activity pipeline upstream only keeps tasks that are working, waiting or unread by their own flag, so a task
  // whose news line is unread while the chat's own flag is not never reaches this list; add those back here, for a
  // bot's chats and a room's threads alike. Archived work stays out, as the pipeline keeps it out.
  if (unreadNews.size > 0) {
    const seen = new Set(entries.map((entry) => entry.task.threadId));
    const queued = (task: { threadId: string }) => Boolean(state.pendingQueued[task.threadId]?.length);
    for (const bot of state.bots) {
      if (bot.hidden) continue;
      for (const task of bot.tasks ?? []) {
        if (task.routineRunId || task.archivedAt !== undefined || seen.has(task.threadId) || asked.has(task.threadId) || !unreadNews.has(task.threadId)) continue;
        seen.add(task.threadId);
        entries.push({ kind: "bot", botId: bot.id, botName: bot.name, task: { ...task, queued: queued(task) } });
      }
    }
    for (const group of state.groups) {
      if (group.dm) continue;
      for (const task of group.tasks ?? []) {
        if (task.archivedAt !== undefined || seen.has(task.threadId) || asked.has(task.threadId) || !unreadNews.has(task.threadId)) continue;
        seen.add(task.threadId);
        entries.push({ kind: "group", groupId: group.id, groupName: groupDisplayName(group), groupThreadId: group.threadId, task: { ...task, ...roomThreadActivity(group, task, state.bots), closedBy: threadRowCloser(task), queued: queued(task) } });
      }
    }
  }
  return entries;
}

/** The conversation open beside the chat, or else the one the chat window shows: a bot's current thread, or the room's
 * (none for a room's feed). */
export function inboxOpenThread(state: Pick<AppState, "activeView" | "selectedId" | "bots" | "groups"> & Partial<Pick<AppState, "forkPanel" | "config">>): OpenThread | undefined {
  const panel = roomFeedEnabled(state.config) ? state.forkPanel : null;
  if (panel) return panel.kind === "bot" ? { kind: "bot", botId: panel.ownerId, threadId: panel.threadId } : { kind: "group", groupId: panel.ownerId, threadId: panel.threadId };
  if (state.activeView !== "chat") return undefined;
  const bot = state.bots.find((one) => one.id === state.selectedId);
  if (bot) return { kind: "bot", botId: bot.id, threadId: bot.threadId };
  const group = state.groups.find((one) => one.id === state.selectedId);
  return group && !roomFeedShows(state.config, group) ? { kind: "group", groupId: group.id, threadId: group.threadId } : undefined;
}

/** The conversations whose news lines have all been read: reading in the Inbox counts as reading them. Finished work
 * the person has read moves to the Done line, and still counts. */
export function readNewsThreads(view: InboxView | null): Set<string> {
  const read = new Set<string>();
  const unread = new Set<string>();
  for (const row of view?.rows ?? []) {
    const threadId = row.origin?.threadId;
    if (!threadId || !(row.tab === "info" || (row.tab === "done" && row.kind === "result"))) continue;
    (row.unread ? unread : read).add(threadId);
  }
  for (const threadId of unread) read.delete(threadId);
  return read;
}

/** The conversations with a news line still unread: neither list treats them as read, whatever the chat's own flag says. */
export function unreadNewsThreads(view: InboxView | null): Set<string> {
  const unread = new Set<string>();
  for (const row of view?.rows ?? []) {
    const threadId = row.origin?.threadId;
    if (!threadId || !(row.tab === "info" || (row.tab === "done" && row.kind === "result"))) continue;
    if (row.unread) unread.add(threadId);
  }
  return unread;
}

/** How many of those conversations still wait to be read: only news with no unread line of its own in the list, so a
 * conversation the line count already covers is never counted twice. */
export function unreadConversations(entries: readonly AttentionThread[], view?: InboxView | null): number {
  const lined = new Set<string>();
  for (const row of view?.rows ?? []) if (row.tab === "info" && row.unread && row.origin?.threadId) lined.add(row.origin.threadId);
  return entries.filter((entry) => entry.task.unread === true && !lined.has(entry.task.threadId)).length;
}

export function InboxActive({ view, current, exclude, faces, filter = {}, work, conversations = true, pin = true, className = "mx-1.5 mb-2" }: {
  view: InboxView | null; current?: OpenThread;
  /** Each work thread's status, by thread (use-room-work.ts). */
  work?: ReadonlyMap<string, WorkStatus>;
  /** The bots' pictures, from botFaces: each row leads with its own. */
  faces: readonly BotFace[];
  /** Conversations the pinned section at the top already shows: these lists leave them out so none appears twice. */
  exclude?: ReadonlySet<string>;
  /** The bot and status the person picked above the lists. */
  filter?: ThreadFilter;
  /** False while only the waiting lines show: what a team's person must fix stays, the conversation list does not. */
  conversations?: boolean;
  /** Offer the pin that keeps these conversations in the sidebar; without it the card shows only while it has rows. */
  pin?: boolean;
  className?: string;
}) {
  const jump = useInboxJump();
  const team = useTeamPeople();
  const pinned = useAttentionPinned();
  const entries = useStoreSelector((state) => inboxAttentionEntries(state, view)
    .filter((entry) => !exclude?.has(entry.task.threadId) && matchesThreadFilter(entry, filter)), sameJson);
  const fixes = inboxFixes(team?.needsYou, view);
  return (
    <>
      {fixes.length > 0 && (
        <section data-inbox-fixes data-inbox-pulse="" className={cn(className, NEEDS_YOU_CARD)}>
          {needsYouPulse}
          {fixes.map((item) => <NeedsYouLine key={`${item.kind}:${item.id}`} item={item} onOpened={closeInbox} />)}
        </section>
      )}
      {conversations && (entries.length > 0 || (pin && pinned)) && (
        <section data-inbox-active aria-label={t("attention.title")} className={cn(className, "rounded-2xl bg-warning/[0.07] p-1")}>
          {pin && <div className="flex justify-end px-1">
            <button type="button" data-inbox-pin onClick={() => setAttentionPinned(!pinned)} aria-label={t(pinned ? "attention.unpin" : "attention.pin")} title={t(pinned ? "attention.unpin" : "attention.pin")}
              className="flex size-6 items-center justify-center rounded-md text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">
              {pinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
            </button>
          </div>}
          <AttentionThreadRows inset entries={entries} faces={faces} unreadDot current={current} onJump={jump} work={work} />
        </section>
      )}
    </>
  );
}
