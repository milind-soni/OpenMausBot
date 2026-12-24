import type { WorkStatus } from "./room-work";
import type { RoomThreadOwner } from "../../shared/room-threads";
import type { AttentionThread } from "@/components/SidebarBotActivity";
import { groupDisplayName } from "@/lib/group-name";
import type { Bot, Group, GroupTask, Message, Task } from "@/state/store";

export type MyWorkReason = "approval" | "assigned" | "mention";

export interface MyWorkViewer {
  email?: string | null;
  name?: string | null;
}

export interface MyWorkItem {
  key: string;
  reason: MyWorkReason;
  title: string;
  ownerLabel: string;
  department?: string;
  entry: AttentionThread;
  updatedAt: number;
  preview?: string;
  ownerName?: string;
}

const REASON_ORDER: Record<MyWorkReason, number> = {
  approval: 0,
  assigned: 1,
  mention: 2,
};

const norm = (value: string | null | undefined): string => value?.trim().toLowerCase() ?? "";

/** Whether a candidate string (email, display name, or `@handle`) refers to the signed-in viewer. */
export function matchesViewer(candidate: string | null | undefined, viewer: MyWorkViewer | null | undefined): boolean {
  const target = norm(candidate).replace(/^@/, "");
  if (!target || !viewer) return false;
  const email = norm(viewer.email);
  if (email && target === email) return true;
  const local = email.split("@")[0];
  if (local && target === local) return true;
  const name = norm(viewer.name);
  if (name && target === name) return true;
  const first = name.split(/\s+/)[0];
  if (first && first.length >= 2 && target === first) return true;
  return false;
}

/** Whether a room thread owner object matches the signed-in viewer. */
export function ownerMatchesViewer(owner: RoomThreadOwner | null | undefined, viewer: MyWorkViewer | null | undefined): boolean {
  if (!owner || !viewer) return false;
  if (owner.email && viewer.email) return norm(owner.email) === norm(viewer.email);
  if (owner.id.includes("@") && viewer.email) return norm(owner.id) === norm(viewer.email);
  return matchesViewer(owner.id, viewer) || (Boolean(norm(viewer.name)) && norm(owner.name) === norm(viewer.name));
}

/** Whether a message body contains an `@mention` directed at the viewer. */
export function textMentionsViewer(text: string | undefined, viewer: MyWorkViewer | null | undefined): boolean {
  if (!text || !text.includes("@") || !viewer) return false;
  const lower = text.toLowerCase();
  const email = norm(viewer.email);
  const name = norm(viewer.name);
  const handles = new Set<string>();
  if (email) {
    handles.add(email);
    const local = email.split("@")[0];
    if (local && local.length >= 2) handles.add(local);
  }
  if (name) {
    handles.add(name);
    const first = name.split(/\s+/)[0];
    if (first && first.length >= 2) handles.add(first);
  }
  for (const handle of handles) {
    const escaped = handle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(`(^|[\\s(])@${escaped}(?=$|[\\s.,!?:;)])`, "i");
    if (pattern.test(lower)) return true;
  }
  return false;
}

function lastMessagePreview(messages: readonly Message[] | undefined): { text?: string; at?: number } {
  if (!messages?.length) return {};
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (msg.kind !== "text") continue;
    const text = msg.text?.trim();
    if (text) return { text, at: msg.at };
  }
  return {};
}

function recentMentionInMessages(messages: readonly Message[] | undefined, viewer: MyWorkViewer): boolean {
  if (!messages?.length) return false;
  let checked = 0;
  for (let i = messages.length - 1; i >= 0 && checked < 6; i -= 1) {
    const msg = messages[i]!;
    if (msg.kind !== "text") continue;
    checked += 1;
    if (textMentionsViewer(msg.text, viewer)) return true;
  }
  return false;
}

function botTasksOf(bot: Bot): Task[] {
  const list = bot.tasks ?? [];
  if (list.some((task) => task.threadId === bot.threadId)) return list;
  return [
    ...list,
    {
      threadId: bot.threadId,
      title: bot.name,
      createdAt: 0,
      updatedAt: bot.messages?.at(-1)?.at ?? 0,
      busy: bot.busy,
      activity: bot.activity,
      unread: bot.unread,
    },
  ];
}

function groupTasksOf(group: Group): GroupTask[] {
  const list = group.tasks ?? [];
  if (list.some((task) => task.threadId === group.threadId)) return list;
  return [
    ...list,
    {
      threadId: group.threadId,
      title: groupDisplayName(group),
      createdAt: group.createdAt,
      updatedAt: group.messages?.at(-1)?.at ?? group.createdAt,
      working: group.working,
      busyBotId: group.busyBotId,
      unread: group.unread,
    },
  ];
}

/**
 * Cross-team personal work queue: collects threads needing approval, non-closed group threads assigned to the viewer,
 * and active handoffs or unread `@mentions` across every visible department.
 */
export function buildMyWorkQueue(input: {
  bots: readonly Bot[];
  groups: readonly Group[];
  pendingQueued: Record<string, unknown[]>;
  viewer: MyWorkViewer | null | undefined;
  mentions?: ReadonlySet<string>;
  work?: ReadonlyMap<string, WorkStatus>;
}): MyWorkItem[] {
  const { bots, groups, pendingQueued, viewer } = input;
  const items: MyWorkItem[] = [];
  const seen = new Set<string>();

  for (const bot of bots) {
    if (bot.hidden) continue;
    const department = bot.section?.trim() || undefined;
    for (const task of botTasksOf(bot)) {
      if (task.archivedAt || task.routineRunId) continue;
      const key = `bot:${bot.id}:${task.threadId}`;
      if (seen.has(key)) continue;
      const isCurrent = task.threadId === bot.threadId;
      const activity = isCurrent ? (task.activity ?? bot.activity) : task.activity;
      const unread = isCurrent ? Boolean(task.unread || bot.unread) : Boolean(task.unread);
      const messages = isCurrent ? bot.messages : undefined;
      const preview = lastMessagePreview(messages);
      const waitingOnViewer = task.handoff?.state === "waiting" && matchesViewer(task.handoff.forPerson?.name, viewer);
      const mentioned = Boolean(viewer && (input.mentions ? input.mentions.has(task.threadId) : unread && recentMentionInMessages(messages, viewer)));

      let reason: MyWorkReason | null = null;
      if (activity === "waiting-on-you") reason = "approval";
      else if (waitingOnViewer || mentioned) reason = "mention";
      if (!reason) continue;

      seen.add(key);
      const queued = Boolean(pendingQueued[task.threadId]?.length);
      const updatedAt = task.updatedAt ?? preview.at ?? task.createdAt ?? 0;
      const title = task.title || bot.name;
      const entry: AttentionThread = {
        kind: "bot",
        botId: bot.id,
        botName: bot.name,
        task: { ...task, queued },
      };
      items.push({ key, reason, title, ownerLabel: bot.name, department, entry, updatedAt, preview: preview.text });
    }
  }

  for (const group of groups) {
    if (group.dm) continue;
    const department = group.section?.trim() || undefined;
    const ownerLabel = groupDisplayName(group);
    for (const task of groupTasksOf(group)) {
      if (task.archivedAt) continue;
      const key = `group:${group.id}:${task.threadId}`;
      if (seen.has(key)) continue;
      const isCurrent = task.threadId === group.threadId;
      const unread = isCurrent ? Boolean(task.unread || group.unread) : Boolean(task.unread);
      const messages = isCurrent ? group.messages : undefined;
      const preview = lastMessagePreview(messages);
      const work = input.work?.get(task.threadId);
      const isOpen = !task.closedAt && work?.kind !== "done";
      const assigned = Boolean(viewer && isOpen && (work?.kind === "needs" ? !work.someoneElse : ownerMatchesViewer(task.owner, viewer)));
      const mentioned = Boolean(viewer && (input.mentions ? input.mentions.has(task.threadId) : unread && recentMentionInMessages(messages, viewer)));

      let reason: MyWorkReason | null = null;
      if (task.activity === "waiting-on-you" && !work?.someoneElse) reason = "approval";
      else if (assigned) reason = "assigned";
      else if (mentioned) reason = "mention";
      if (!reason) continue;

      seen.add(key);
      const updatedAt = task.updatedAt ?? preview.at ?? task.createdAt ?? 0;
      const title = task.title || ownerLabel;
      const entry: AttentionThread = {
        kind: "group",
        groupId: group.id,
        groupName: ownerLabel,
        groupThreadId: group.threadId,
        task: {
          threadId: task.threadId,
          title,
          createdAt: task.createdAt,
          updatedAt: task.updatedAt,
          unread: task.unread,
          activity: task.activity,
          busy: Boolean(task.working || task.busyBotId),
          queued: false,
        },
      };
      items.push({
        key,
        reason,
        title,
        ownerLabel,
        department,
        entry,
        updatedAt,
        preview: work?.label ?? preview.text,
        ownerName: task.owner?.name,
      });
    }
  }

  items.sort((a, b) => {
    const byReason = REASON_ORDER[a.reason] - REASON_ORDER[b.reason];
    if (byReason !== 0) return byReason;
    return b.updatedAt - a.updatedAt;
  });
  return items;
}

/** Distinct named departments represented in the current queue, preserving first-seen order. */
export function workQueueDepartments(items: readonly MyWorkItem[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!item.department || seen.has(item.department)) continue;
    seen.add(item.department);
    out.push(item.department);
  }
  return out;
}
