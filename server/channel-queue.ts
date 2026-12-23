// Follow-ups sent while a channel works stay off the transcript until it settles, so the current responder cannot appear
// to answer words it never saw.

import { newId } from "./contracts.ts";
import { chatFollowups, saveChatFollowup, settleChatFollowups, type FollowupPayload } from "./message-db.ts";
import { drainCoalesceHead, DRAIN_COALESCE_MAX_ITEMS } from "./admission.ts";
import type { ResolvedSender } from "../shared/wire.ts";
import type { UsageTrigger } from "./usage-ledger.ts";
import type { RoomPick } from "./room-pointed.ts";
import type { Message } from "./store.ts";

export interface ChannelQueueItem {
  id: string;
  text: string;
  replyToId?: string;
  sendId?: string;
  mode: "chat" | "goal";
  via?: "api";
  sender?: ResolvedSender;
  trigger?: UsageTrigger;
  reaction?: string;
  /** Bot ids picked from the @ list; the turn that drains this line reads its @names with them. */
  mentions?: string[];
  widgetBotId?: string;
  widgetPress?: Message["widgetPress"];
  /** What the person pointed at in a member's page; only that page's bot reads it. */
  pointed?: RoomPick;
  /** Spoken in this room meeting: it runs as its own turn and is never steered into another. */
  meetingId?: string;
  /** RBAC role of the session that queued this room message. */
  sessionRole?: string;
  queuedAt: number;
}

type StoredChannelPayload = FollowupPayload & { reaction?: string; pointed?: RoomPick; sessionRole?: string };

interface ChannelQueueEntry {
  groupId: string;
  items: ChannelQueueItem[];
}

const queues = new Map<string, ChannelQueueEntry>();
const heldQueues = new Map<string, HeldChannelQueue>();
/** Lines the engine took whose transcript write failed; their journal rows stay dispatching so a restart recovers them for review. */
const unrecordedSteers = new Map<string, Pick<ChannelQueueItem, "id" | "sendId" | "sender">[]>();
const unsettledChannelHeads = new Set<string>();
let unsettledHeadsWarned = false;

/** Retire accepted head rows whose journal deletion failed, retrying on later queue work instead of leaving them in flight. */
function retireSettledChannelHeads(ids: readonly string[]): void {
  for (const id of ids) unsettledChannelHeads.add(id);
  if (unsettledChannelHeads.size === 0) return;
  try {
    settleChatFollowups([...unsettledChannelHeads], null);
    unsettledChannelHeads.clear();
    unsettledHeadsWarned = false;
  } catch (error) {
    if (!unsettledHeadsWarned) {
      console.warn("channel-queue: could not retire settled head", error);
      unsettledHeadsWarned = true;
    }
  }
}

function heldQueueKey(groupId: string, threadId: string): string {
  return `${groupId}:${threadId}`;
}

export function restoreChannelMessages(): void {
  queues.clear();
  heldQueues.clear();
  unrecordedSteers.clear();
  unsettledChannelHeads.clear();
  unsettledHeadsWarned = false;
  for (const row of chatFollowups("channel")) {
    if (row.status !== "pending") continue;
    const entry = queues.get(row.threadId) ?? { groupId: row.ownerId, items: [] };
    if (entry.groupId !== row.ownerId) throw new Error("queued task belongs to another channel");
    // a channel line is only ever stamped "api"; "call" belongs to 1:1 rows
    const { via, sessionRole, ...payload } = row.payload as StoredChannelPayload;
    const cleanRole = typeof sessionRole === "string" && sessionRole.trim() ? sessionRole.trim() : undefined;
    entry.items.push({
      ...payload,
      ...(via === "api" ? { via } : {}),
      ...(cleanRole ? { sessionRole: cleanRole } : {}),
      id: row.id,
      mode: row.payload.mode ?? "chat",
      queuedAt: row.payload.queuedAt ?? Date.now(),
    });
    queues.set(row.threadId, entry);
  }
}

export interface QueuedChannelMessage {
  id: string;
  queuedAt: number;
}

export function queueChannelMessage(
  groupId: string,
  threadId: string,
  text: string,
  options: {
    replyToId?: string;
    sendId?: string;
    mode?: "chat" | "goal";
    via?: "api";
    sender?: ResolvedSender;
    trigger?: UsageTrigger;
    reaction?: string;
    mentions?: string[];
    widgetBotId?: string;
    widgetPress?: Message["widgetPress"];
    pointed?: RoomPick;
    meetingId?: string;
    sessionRole?: string;
  } = {},
): QueuedChannelMessage {
  const entry = queues.get(threadId) ?? { groupId, items: [] };
  if (entry.groupId !== groupId) throw new Error("queued task belongs to another channel");
  const sessionRole = options.sessionRole?.trim() || undefined;
  const item: ChannelQueueItem = {
    id: newId(),
    text,
    replyToId: options.replyToId,
    sendId: options.sendId,
    mode: options.mode ?? "chat",
    via: options.via,
    sender: options.sender,
    trigger: options.trigger,
    ...(options.reaction ? { reaction: options.reaction } : {}),
    ...(options.mentions?.length ? { mentions: options.mentions } : {}),
    ...(options.widgetBotId ? { widgetBotId: options.widgetBotId } : {}),
    ...(options.widgetPress ? { widgetPress: options.widgetPress } : {}),
    ...(options.pointed ? { pointed: options.pointed } : {}),
    ...(options.meetingId ? { meetingId: options.meetingId } : {}),
    ...(sessionRole ? { sessionRole } : {}),
    queuedAt: Date.now(),
  };
  saveChatFollowup({ id: item.id, kind: "channel", ownerId: groupId, threadId, payload: item });
  entry.items.push(item);
  queues.set(threadId, entry);
  return { id: item.id, queuedAt: item.queuedAt };
}

export function queuedChannelMessage(
  groupId: string,
  threadId: string,
  sendId: string,
): ChannelQueueItem | null {
  const entry = queues.get(threadId);
  if (!entry || entry.groupId !== groupId) return null;
  return entry.items.find((item) => item.sendId === sendId) ?? null;
}

/** The waiting line under that id, and the conversation it waits in. */
export function channelQueueItem(groupId: string, queueId: string): { threadId: string; item: ChannelQueueItem } | null {
  for (const [threadId, entry] of queues) {
    const item = entry.groupId === groupId ? entry.items.find((candidate) => candidate.id === queueId) : undefined;
    if (item) return { threadId, item };
  }
  return null;
}

export function cancelChannelMessage(groupId: string, queueId: string): boolean {
  for (const [threadId, entry] of queues) {
    if (entry.groupId !== groupId) continue;
    const items = entry.items.filter((item) => item.id !== queueId);
    if (items.length === entry.items.length) continue;
    settleChatFollowups([queueId], "cancelled");
    if (items.length === 0) queues.delete(threadId);
    else queues.set(threadId, { groupId, items });
    return true;
  }
  return false;
}

export type ChannelQueueDrainResult = "started" | "failed" | "missing" | "ended";
export const QUEUED_CHANNEL_START_FAILURE = "queued channel message could not start";

export function reportedQueueFailure(messages: readonly Message[], queueId: string): boolean {
  return messages.some((message) => message.kind === "activity" && message.tool?.failedQueueIds?.includes(queueId));
}

export interface HeldChannelQueue {
  groupId: string;
  threadId: string;
  items: ChannelQueueItem[];
  /** The head group handed to the engine; a concurrent steer of any of these lines waits on that steer. */
  submittedIds?: string[];
  /** Set when a refused steer could not return its words to the live queue; retried without steering again. */
  recovery?: { pendingIds: string[] | null; warned?: boolean };
}

/** The entry leaves first, so a room settling meanwhile can never also drain the same words. Only the head group can be
 * lifted, and the caller must either restore the held queue or settle its head group. */
export function holdChannelQueue(groupId: string, threadId: string, queueId: string): HeldChannelQueue | null {
  retryHeldChannelQueueRestores();
  const key = heldQueueKey(groupId, threadId);
  if (heldQueues.has(key)) return null;
  const entry = queues.get(threadId);
  if (!entry || entry.groupId !== groupId || entry.items[0]?.id !== queueId) return null;
  queues.delete(threadId);
  const held = { groupId, threadId, items: entry.items };
  heldQueues.set(key, held);
  return held;
}

/** An in-flight hold's item, and whether it is in the active steer's submitted prefix (or, before submission, its head). */
export function heldChannelQueueItem(
  groupId: string,
  threadId: string,
  queueId: string,
): { item: ChannelQueueItem; head: boolean } | null {
  const held = heldQueues.get(heldQueueKey(groupId, threadId));
  if (!held) return null;
  const item = held.items.find((candidate) => candidate.id === queueId);
  if (!item) return null;
  const submitted = held.submittedIds ?? [headChannelGroup(held.items)[0]?.id];
  return { item, head: submitted.includes(queueId) };
}

/** A line held by an in-flight steer, so a retried send answers with it instead of queueing it twice. */
export function heldQueuedChannelMessage(groupId: string, threadId: string, sendId: string): ChannelQueueItem | null {
  return heldQueues.get(heldQueueKey(groupId, threadId))?.items.find((item) => item.sendId === sendId) ?? null;
}

export function unrecordedChannelSteer(
  groupId: string,
  threadId: string,
  match: { queueId: string } | { sendId: string },
): Pick<ChannelQueueItem, "id" | "sendId" | "sender"> | null {
  return unrecordedSteers.get(heldQueueKey(groupId, threadId))
    ?.find((item) => "queueId" in match ? item.id === match.queueId : item.sendId === match.sendId) ?? null;
}

export function channelQueueHeld(groupId: string, threadId: string): boolean {
  return heldQueues.has(heldQueueKey(groupId, threadId));
}

export function channelQueueRecoveryPending(): boolean {
  return unsettledChannelHeads.size > 0 || [...heldQueues.values()].some((held) => held.recovery);
}

/** The head group is now handed to the engine, so a restart must recover it as interrupted rather than replay it. */
export function beginHeldChannelQueueSteer(
  held: HeldChannelQueue,
  headItems: readonly ChannelQueueItem[] = headChannelGroup(held.items),
): void {
  const ids = headItems.map((item) => item.id);
  settleChatFollowups(ids, "dispatching");
  held.submittedIds = ids;
}

export function releaseHeldChannelQueue(held: HeldChannelQueue): void {
  if (held.recovery) return;
  const key = heldQueueKey(held.groupId, held.threadId);
  if (heldQueues.get(key) === held) heldQueues.delete(key);
}

/** Words queued while the hold was open keep their place behind the restored items. */
export function restoreHeldChannelQueue(
  held: HeldChannelQueue,
  options: { pending?: boolean; head?: readonly ChannelQueueItem[] } = {},
): void {
  const pendingIds = options.pending === true
    ? (options.head ?? headChannelGroup(held.items)).map((item) => item.id)
    : held.recovery?.pendingIds ?? null;
  try {
    if (pendingIds?.length) settleChatFollowups(pendingIds, "pending");
    const existing = queues.get(held.threadId);
    if (existing && existing.groupId !== held.groupId) throw new Error("queued task belongs to another channel");
    queues.set(held.threadId, {
      groupId: held.groupId,
      items: existing ? [...held.items, ...existing.items] : held.items,
    });
  } catch (error) {
    held.recovery = { ...held.recovery, pendingIds };
    throw error;
  }
  delete held.recovery;
  releaseHeldChannelQueue(held);
}

/** Retries returning refused words to the live queue and retiring settled head rows after transient write failures. */
export function retryHeldChannelQueueRestores(): void {
  retireSettledChannelHeads([]);
  for (const held of heldQueues.values()) {
    if (!held.recovery) continue;
    try { restoreHeldChannelQueue(held); }
    catch (error) {
      if (!held.recovery?.warned) {
        console.warn("channel-queue: could not restore held queue", error);
        if (held.recovery) held.recovery.warned = true;
      }
    }
  }
}

/** The queue is already lifted, so restore first, then let the error reach the request. */
export function resolveHeldReplyTarget<T>(
  held: HeldChannelQueue,
  resolve: (threadId: string, replyToId: string) => T,
): T | undefined {
  const head = held.items[0];
  if (!head?.replyToId) return undefined;
  try {
    return resolve(held.threadId, head.replyToId);
  } catch (error) {
    restoreHeldChannelQueue(held);
    throw error;
  }
}

/** A restart must not replay the steered words as a fresh follow-up. */
export function settleHeldChannelQueueHead(
  held: HeldChannelQueue,
  headItems: readonly ChannelQueueItem[] = headChannelGroup(held.items),
  recordedIds?: readonly string[],
): void {
  const headIds = headItems.map((item) => item.id);
  const recorded = recordedIds ? new Set(recordedIds) : null;
  const unrecorded = recorded ? headItems.filter((item) => !recorded.has(item.id)) : [];
  if (unrecorded.length > 0) {
    const key = heldQueueKey(held.groupId, held.threadId);
    unrecordedSteers.set(key, [
      ...unrecordedSteers.get(key) ?? [],
      ...unrecorded.map(({ id, sendId, sender }) => ({ id, sendId, sender })),
    ]);
  }
  const idSet = new Set(headIds);
  const rest = held.items.filter((item) => !idSet.has(item.id));
  try {
    if (rest.length === 0) return;
    const existing = queues.get(held.threadId);
    if (existing && existing.groupId !== held.groupId) throw new Error("queued task belongs to another channel");
    queues.set(held.threadId, {
      groupId: held.groupId,
      items: existing ? [...rest, ...existing.items] : rest,
    });
    delete held.recovery;
  } catch (error) {
    // The head is already in the engine's turn; only the unsubmitted tail returns to recovery.
    if (rest.length > 0) {
      held.items = rest;
      held.recovery = { pendingIds: null };
      held.submittedIds = [];
    }
    throw error;
  } finally {
    retireSettledChannelHeads(recorded ? headIds.filter((id) => recorded.has(id)) : headIds);
    releaseHeldChannelQueue(held);
  }
}

/** Drops the leading lines of meetings that are over, where dropping them at the end failed. The rows never count as
 * dispatched, so a restart does not bring their words back. */
function dropEndedHead(entry: ChannelQueueEntry, over: (meetingId: string) => boolean): boolean {
  const next = entry.items.findIndex((item) => !item.meetingId || !over(item.meetingId));
  const count = next === -1 ? entry.items.length : next;
  if (count === 0) return false;
  settleChatFollowups(entry.items.slice(0, count).map((item) => item.id), "cancelled");
  entry.items.splice(0, count);
  return true;
}

/** Removing first makes repeated settle notifications harmless. */
export function drainChannelMessages(
  isWorking: (groupId: string, threadId: string) => boolean,
  run: (input: { groupId: string; threadId: string; items: ChannelQueueItem[]; sessionRole?: string }) => void | Promise<void>,
  ended?: { over(meetingId: string): boolean; dropped(threadId: string): void },
): void {
  retryHeldChannelQueueRestores();
  for (const [threadId, entry] of queues) {
    if (heldQueues.has(heldQueueKey(entry.groupId, threadId))) continue;
    if (isWorking(entry.groupId, threadId)) continue;
    try {
      if (ended && dropEndedHead(entry, ended.over)) ended.dropped(threadId);
    } catch (error) {
      console.warn("channel-queue: could not drop an ended meeting's line; its thread waits", error);
      continue;
    }
    if (entry.items.length === 0) {
      queues.delete(threadId);
      continue;
    }
    // A drained turn shares one routing target; an explicit steer keeps each line's reply context.
    const group = drainCoalesceHead(entry.items, (item) => JSON.stringify([coalesceIdentity(item), item.replyToId ?? null]),
      (item) => item.queuedAt, DRAIN_COALESCE_MAX_ITEMS);
    const ids = group.map((item) => item.id);
    settleChatFollowups(ids, "dispatching");
    entry.items.splice(0, group.length);
    if (entry.items.length === 0) queues.delete(threadId);
    const sessionRole = group[0]?.sessionRole;
    let running: void | Promise<void>;
    try { running = run({ groupId: entry.groupId, threadId, items: group, ...(sessionRole ? { sessionRole } : {}) }); }
    catch (error) { console.warn("channel-queue: queued dispatch threw", error); running = Promise.reject(error); }
    void Promise.resolve(running).then(
      () => settleChatFollowups(ids, null),
      () => settleChatFollowups(ids, "interrupted"),
    ).catch((error) => console.warn("channel-queue: could not settle durable follow-up", error));
  }
}

export function headChannelGroup(items: readonly ChannelQueueItem[]): ChannelQueueItem[] {
  return drainCoalesceHead(items, coalesceIdentity, (item) => item.queuedAt, DRAIN_COALESCE_MAX_ITEMS);
}

function coalesceIdentity(item: ChannelQueueItem): string {
  if (item.meetingId) return `meeting:${item.id}`;
  const role = item.sessionRole ?? "";
  if (item.via === "api") return `api:${role}:${item.id}`;
  if (item.mode !== "chat") return `mode:${item.mode}:${role}:${item.id}`;
  if (item.widgetBotId) return `widget:${role}:${item.id}`;
  if (item.pointed) return `pointed:${role}:${item.id}`;
  const person = item.sender ? `person:${item.sender.id ?? item.sender.name}` : "person:local";
  return `${person}|role:${role}`;
}

/** A meeting that ends drops the lines it still had waiting. */
export function cancelMeetingLines(threadId: string, meetingId: string): number {
  const entry = queues.get(threadId);
  if (!entry) return 0;
  const dropped = entry.items.filter((item) => item.meetingId === meetingId).map((item) => item.id);
  if (!dropped.length) return 0;
  settleChatFollowups(dropped, "cancelled");
  const items = entry.items.filter((item) => item.meetingId !== meetingId);
  if (items.length) queues.set(threadId, { groupId: entry.groupId, items });
  else queues.delete(threadId);
  return dropped.length;
}

export function queuedChannelSends(threadId: string): number {
  return queues.get(threadId)?.items.length ?? 0;
}

export const _queuedChannelCount = queuedChannelSends;

export function createChannelDrain(ready: () => boolean, run: (watch?: string) => ChannelQueueDrainResult | undefined) {
  let draining = false, owed = false;
  return function drain(watch?: string): ChannelQueueDrainResult | undefined {
    if (!ready()) return;
    if (draining) { owed = true; return; }
    draining = true;
    try { return run(watch); }
    finally {
      draining = false;
      if (owed) { owed = false; drain(); }
    }
  };
}

export function queuedChannelInput(items: ChannelQueueItem[]) {
  return {
    head: items[0]!, last: items[items.length - 1]!,
    text: items.map(item => item.text).join("\n\n"),
    mentions: items.flatMap(item => item.mentions ?? []),
    pointed: items.find(item => item.pointed)?.pointed,
  };
}
