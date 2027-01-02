// Mid-turn sends wait here off the transcript (else they become the active leaf mid-turn) and survive Stop: stop-then-steer is the feature.

import { newId } from "./contracts.ts";
import { chatFollowups, saveChatFollowup, settleChatFollowups, type FollowupPayload } from "./message-db.ts";
import { reorderChatFollowups } from "./followup-reorder.ts";
import { drainCoalesceHead } from "./admission.ts";
import { spokenLineFields } from "./live-call-record.ts";
import { workOriginSchema, type WorkOrigin } from "./peer-provenance.ts";
import type { BotQueuedMessages, ResolvedSender, SteerQueueReason } from "../shared/wire.ts";
import type { BotRecord, Message } from "./store.ts";
import { isTurnCommand } from "./turn-commands.ts";
import { modificationContinuationPrompt } from "./task-modification.ts";
import type { UsageTrigger } from "./usage-ledger.ts";

export interface SteerStore {
  bot(id: string): BotRecord | null;
  projectBotForTask?(botId: string, threadId: string): BotRecord | null;
  appendMessage(threadId: string, message: Omit<Message, "id" | "at">): Message;
  patchMessage(threadId: string, messageId: string, patch: Partial<Message>): Message | null;
  messagesFor?(threadId: string): Message[];
}

interface QueueEntry {
  botId: string;
  items: Array<{
    messageId: string;
    text: string;
    prompt: string;
    replyToId?: string;
    sendId?: string;
    dataContext?: Message["dataContext"];
    telegramReplyContext?: string;
    reason?: SteerQueueReason;
    blockedBy?: "images";
    /** Queued by a bot running unattended: the drained turn inherits it (a queue is a delay, not a person at the keyboard). */
    unattended?: boolean;
    peerAsk?: Message["peerAsk"];
    origin?: WorkOrigin;
    sender?: ResolvedSender;
    trigger?: UsageTrigger;
    queuedAt: number;
    /** When it was typed, if that was before it was queued. */
    typedAt?: number;
    via?: "call";
    callId?: string;
    fromApp?: Message["fromApp"];
    /** What the person pointed at or commented on, as the transcript row shows it. */
    pointedRefs?: Message["pointed"];
    wordsFrom?: Message["wordsFrom"];
    reaction?: string;
    relay?: Message["relay"];
    /** The person's row already in the transcript, steered into a turn that was stopped before it read it: it runs as
     * it is, never as a second copy. */
    rowId?: string;
    /** Bot ids picked from the @ list. */
    mentions?: string[];
    tagAnswers?: true;
    modification?: true;
    originalRequestId?: string;
  }>;
}

export type SteerQueueHead = Pick<QueueEntry["items"][number], "trigger" | "sender" | "peerAsk" | "origin" | "mentions" | "tagAnswers" | "originalRequestId">;

const queues = new Map<string, QueueEntry>();

export interface HeldSteerQueue {
  botId: string;
  threadId: string;
  items: QueueEntry["items"];
  /** The whole queue's order when these left it, so restored lines return to their places among those that stayed. */
  order: string[];
}

/** Placement hints stored beside a follow-up payload; rows from older builds do not carry them. */
type PlacedPayload = FollowupPayload & { first?: boolean; aheadOfOthers?: string };

/** What a queued direct message pointed at or commented on, whose words it carries and when it was typed, for its line in the conversation. */
export function queuedPointed(payload: Pick<FollowupPayload, "pointedRefs" | "wordsFrom" | "queuedAt" | "typedAt">): Pick<Message, "pointed" | "wordsFrom" | "typedAt"> {
  const typedAt = payload.typedAt ?? payload.queuedAt;
  return { ...(typedAt !== undefined ? { typedAt } : {}), ...(payload.pointedRefs?.length ? { pointed: payload.pointedRefs } : {}), ...(payload.wordsFrom !== undefined ? { wordsFrom: payload.wordsFrom } : {}) };
}

/** Reference data stays on the queued line, separate from its own words. */
export function queuedMessageContext(item: Pick<FollowupPayload, "dataContext" | "telegramReplyContext">): Pick<Message, "dataContext" | "telegramReplyContext"> {
  return { ...(item.dataContext ? { dataContext: item.dataContext } : {}), ...(item.telegramReplyContext ? { telegramReplyContext: item.telegramReplyContext } : {}) };
}

/** `first`: ahead of everything queued but the person's own messages sent before it; with `aheadOfOthers` (the person
 * whose request runs, where several people write), ahead of everyone else's too. Live enqueue and restore share this, so
 * the two orders cannot drift. */
function insertQueuedItem(entry: QueueEntry, item: QueueEntry["items"][number], first?: boolean, aheadOfOthers?: string): void {
  const ahead = !first ? -1 : entry.items.findIndex(other => {
    if (item.modification) return !other.modification || other.queuedAt > item.queuedAt;
    return other.peerAsk !== undefined || other.unattended === true || other.queuedAt > item.queuedAt
      || (aheadOfOthers !== undefined && other.sender?.id !== aheadOfOthers);
  });
  if (ahead < 0) entry.items.push(item);
  else entry.items.splice(ahead, 0, item);
}

export function restoreSteeredMessages(): void {
  queues.clear();
  for (const row of chatFollowups("bot")) {
    if (row.status !== "pending") continue;
    const entry = queues.get(row.threadId) ?? { botId: row.ownerId, items: [] };
    if (entry.botId !== row.ownerId) throw new Error("queued task belongs to another bot");
    const { via, callId, origin: storedOrigin, first, aheadOfOthers, ...payload } = row.payload as PlacedPayload;
    const origin = workOriginSchema.safeParse(storedOrigin);
    insertQueuedItem(entry, {
      ...payload,
      ...spokenLineFields(via, callId),
      ...(origin.success ? { origin: origin.data } : {}),
      messageId: row.id,
      prompt: row.payload.prompt ?? row.payload.text,
      // A row from a build before queuedAt has no time of its own: it was written before anything this build queues,
      // and a fixed time keeps a later first insert behind it on every restart.
      queuedAt: row.payload.queuedAt ?? 0,
    }, first ?? payload.modification, aheadOfOthers);
    queues.set(row.threadId, entry);
  }
}
const listeners = new Set<() => void>();
const changed = () => {
  for (const listener of listeners) {
    try { listener(); }
    catch { console.warn("steer-queue: change listener failed"); }
  }
};

/** Public pending chips only: never expose provider prompts or reply context. `shownSender`: where several people write,
 * whose each chip is. */
export function queuedSteerSnapshot(ownsThread: (botId: string, threadId: string) => boolean, whyHeld: (threadId: string, reason: SteerQueueReason | undefined) => string | undefined = () => undefined,
  shownSender: (threadId: string, sender: ResolvedSender) => ResolvedSender | undefined = () => undefined): BotQueuedMessages {
  return Object.fromEntries([...queues]
    .filter(([threadId, entry]) => ownsThread(entry.botId, threadId))
    .map(([threadId, entry]) => [threadId, entry.items.filter((item) => !item.rowId).map((item) => ({
      queueId: item.messageId, text: item.text, ...(item.reason ? { reason: item.reason, why: whyHeld(threadId, item.reason) } : {}),
      ...(item.sender && shownSender(threadId, item.sender) ? { sender: shownSender(threadId, item.sender) } : {}),
      ...(item.modification ? { modification: true as const } : {}),
    }))]));
}

export function onSteeredQueueChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export interface QueuedSteer {
  id: string;
  queuedAt: number;
}

export function queueSteeredMessage(
  botId: string,
  threadId: string,
  text: string,
  options: { prompt?: string; replyToId?: string; sendId?: string; blockedBy?: "images"; dataContext?: Message["dataContext"]; telegramReplyContext?: string; reason?: SteerQueueReason; unattended?: boolean; peerAsk?: Message["peerAsk"]; origin?: WorkOrigin; sender?: ResolvedSender; trigger?: UsageTrigger; callId?: string; via?: "call"; reaction?: string; fromApp?: Message["fromApp"]; pointedRefs?: Message["pointed"]; wordsFrom?: Message["wordsFrom"]; relay?: Message["relay"]; rowId?: string; first?: boolean; queuedAt?: number; typedAt?: number; mentions?: string[]; tagAnswers?: true; aheadOfOthers?: string; modification?: true; originalRequestId?: string } = {},
): QueuedSteer {
  const id = newId();
  const entry = queues.get(threadId) ?? { botId, items: [] };
  if (entry.botId !== botId) throw new Error("queued task belongs to another bot");
  const item = {
    messageId: id,
    text,
    prompt: options.prompt ?? text,
    replyToId: options.replyToId,
    sendId: options.sendId,
    dataContext: options.dataContext,
    ...(options.telegramReplyContext ? { telegramReplyContext: options.telegramReplyContext } : {}),
    reason: options.reason,
    ...(options.blockedBy ? { blockedBy: options.blockedBy } : {}),
    unattended: options.unattended,
    peerAsk: options.peerAsk,
    ...(options.origin ? { origin: options.origin } : {}),
    sender: options.sender,
    trigger: options.trigger,
    queuedAt: options.queuedAt ?? Date.now(),
    ...(options.typedAt !== undefined ? { typedAt: options.typedAt } : {}),
    ...spokenLineFields(options.via, options.callId),
    ...(options.fromApp ? { fromApp: options.fromApp } : {}),
    ...(options.pointedRefs?.length ? { pointedRefs: options.pointedRefs } : {}),
    ...(options.wordsFrom !== undefined ? { wordsFrom: options.wordsFrom } : {}),
    ...(options.reaction ? { reaction: options.reaction } : {}),
    ...(options.relay ? { relay: options.relay } : {}),
    ...(options.rowId ? { rowId: options.rowId } : {}),
    ...(options.mentions?.length ? { mentions: options.mentions } : {}),
    ...(options.tagAnswers ? { tagAnswers: true as const } : {}),
    ...(options.modification ? { modification: true as const, originalRequestId: options.originalRequestId } : {}),
  };
  const placed: PlacedPayload = {
    ...item,
    ...(options.first || item.modification ? { first: true } : {}),
    ...(options.aheadOfOthers !== undefined ? { aheadOfOthers: options.aheadOfOthers } : {}),
  };
  saveChatFollowup({ id, kind: "bot", ownerId: botId, threadId, payload: placed });
  insertQueuedItem(entry, item, placed.first, placed.aheadOfOthers);
  queues.set(threadId, entry);
  changed();
  return { id, queuedAt: item.queuedAt };
}

export function queuedThreadPosition(botId: string, threadId: string): number | null {
  let position = 0;
  for (const [candidate, entry] of queues) {
    if (entry.botId !== botId || !entry.items.some((item) => item.reason === "capacity" || item.reason === "group-turn")) continue;
    position += 1;
    if (candidate === threadId) return position;
  }
  return null;
}

export function hasQueuedSteeredMessages(botId: string, threadId: string): boolean {
  const entry = queues.get(threadId);
  return entry?.botId === botId && entry.items.length > 0;
}

function isQueuedPersonMessage(item: QueueEntry["items"][number]): boolean {
  return !item.peerAsk && !item.unattended && !item.relay && !item.fromApp;
}

/** A message the person typed waits to run next, not a teammate's ask, an incident report, a relay or unattended work. */
export function hasQueuedPersonMessage(botId: string, threadId: string): boolean {
  const entry = queues.get(threadId);
  return entry?.botId === botId && entry.items.some(isQueuedPersonMessage);
}

export function isSteeredMessageQueued(botId: string, threadId: string, queueId: string): boolean {
  const entry = queues.get(threadId);
  return entry?.botId === botId && entry.items.some((item) => item.messageId === queueId);
}

/** Entries leave the map before running, so racing settles never fire one queue twice; one coalesced group drains per settle. */
export function drainSteeredMessages(
  store: SteerStore,
  run: (
    botId: string,
    threadId: string,
    prompt: string,
    userMessage: Message,
    excludeIds: string[],
    unattended: boolean,
    head: SteerQueueHead,
  ) => void | Promise<void>,
  isBlocked?: (botId: string, threadId: string, head: SteerQueueHead) => boolean,
  chiefChat?: (bot: BotRecord, threadId: string) => boolean,
): void {
  // deleting only the entry being visited is safe under Map iteration
  for (const [threadId, entry] of queues) {
    if (steering.has(threadId)) continue;
    const bot = store.projectBotForTask
      ? store.projectBotForTask(entry.botId, threadId)
      : store.bot(entry.botId);
    if (!bot) {
      settleChatFollowups(entry.items.map((item) => item.messageId), "cancelled");
      queues.delete(threadId);
      changed();
      continue;
    }
    if (bot.busy || isBlocked?.(entry.botId, threadId, entry.items[0])) continue;
    // isBlocked can re-enter this drain; if a nested drain took this entry, it is stale.
    if (queues.get(threadId) !== entry) continue;
    const chiefInbox = chiefChat?.(bot, threadId);
    const isPlain = (item: QueueEntry["items"][number]) => isQueuedPersonMessage(item) && !item.via &&
      (item.trigger?.kind === "user" || item.trigger?.kind === "owner");
    const classify = chiefInbox && isPlain(entry.items[0]!);
    const identity = (item: QueueEntry["items"][number]) => chiefInbox
      ? `${coalesceIdentity(item)}:${isPlain(item) ? "plain" : "other"}` : coalesceIdentity(item);
    const group = drainCoalesceHead(entry.items, identity, (item) => item.queuedAt, classify ? 20 : undefined);
    const ids = group.map((item) => item.messageId);
    settleChatFollowups(ids, "dispatching");
    const rest = entry.items.slice(group.length);
    if (rest.length > 0) queues.set(threadId, { botId: entry.botId, items: rest });
    else queues.delete(threadId);
    changed();
    let running: void | Promise<void>;
    try {
      const appended: Message[] = [];
      const continuing = group.every((item) => item.modification === true);
      const source = group[0]?.originalRequestId;
      const original = continuing && source ? store.messagesFor?.(threadId).find(row => row.id === source && row.role === "user" && row.kind === "text" && !row.peopleOnly) : undefined;
      for (const item of group) {
        const recorded = item.rowId ? store.messagesFor?.(threadId).find((message) => message.id === item.rowId) : undefined;
        appended.push(
          recorded ?? store.appendMessage(threadId, {
            role: "user",
            kind: "text",
            text: item.text,
            replyToId: item.replyToId,
            sendId: item.sendId,
            ...queuedMessageContext(item),
            queueId: item.messageId,
            ...(original ? { originalRequestId: original.id } : {}),
            peerAsk: item.peerAsk,
            sender: item.sender,
            ...spokenLineFields(item.via, item.callId),
            ...(item.fromApp ? { fromApp: item.fromApp } : {}),
            ...queuedPointed(item),
            ...(item.relay ? { relay: item.relay } : {}),
            ...(item.reaction ? { reaction: item.reaction } : {}),
          }),
        );
      }
      const last = appended.at(-1);
      if (!last) continue;
      // A blank line keeps each message its own Markdown block; otherwise a trailing attachment tag merges into the next and stops being an image.
      const joined = group.map((item, index) => classify && group.length > 1
        ? `Message ${index + 1} of ${group.length}:\n\n${item.prompt}` : item.prompt).join("\n\n");
      const prompt = continuing ? modificationContinuationPrompt(original?.text, group.map((item) => item.prompt)) : joined;
      const mentions = group.flatMap((item) => item.mentions ?? []);
      running = run(
        entry.botId,
        threadId,
        prompt,
        last,
        appended.map((message) => message.id),
        // One unattended line makes the turn unattended: a person's words in the group cannot re-attend a bot's own.
        group.some((item) => item.unattended === true),
        { ...(original ? { originalRequestId: original.id } : {}), trigger: group[0].trigger, sender: group[0].sender, peerAsk: group[0].peerAsk, origin: group[0].origin, ...(mentions.length ? { mentions } : {}),
          ...(group.some((item) => item.tagAnswers) ? { tagAnswers: true as const } : {}) },
      );
    } catch (error) { console.warn("steer-queue: queued dispatch threw", error); running = Promise.reject(error); }
    void Promise.resolve(running).then(
      () => settleChatFollowups(ids, null),
      () => settleChatFollowups(ids, "interrupted"),
    ).catch((error) => console.warn("steer-queue: could not settle durable follow-up", error));
  }
}

/** Who sent it, provenance included: a bot's own work never merges with a person's texts, nor a spoken line with a typed one. */
function coalesceIdentity(item: QueueEntry["items"][number]): string {
  if (item.peerAsk?.incident) return "incident";
  if (item.peerAsk) return `peer:${item.peerAsk.botId}:${item.unattended === true ? "unattended" : "attended"}:${JSON.stringify(item.origin ?? null)}`;
  if (item.unattended === true) return "unattended";
  // Joined to other lines, a command is no longer one.
  if (isTurnCommand(item.text)) return `command:${item.messageId}`;
  // A selected excerpt belongs to exactly one request, not a coalesced batch.
  if (item.telegramReplyContext) return `telegram-reply:${item.messageId}`;
  const mode = item.tagAnswers ? "tags:" : "";
  const person = item.sender ? `person:${item.sender.id ?? item.sender.name}` : "person:local";
  const source = mode + (item.via === "call" ? `call:${item.callId ?? ""}|${person}` : person);
  const task = item.modification ? JSON.stringify(["modify", item.originalRequestId, source]) : source;
  return item.fromApp ? JSON.stringify(["app", item.fromApp.messageId, task]) : task;
}

export function queuedSteeredMessage(
  botId: string,
  threadId: string,
  sendId: string,
): { id: string; text: string; queuedAt: number; replyToId?: string; reason?: SteerQueueReason; blockedBy?: "images"; modification?: true } | null {
  const entry = queues.get(threadId);
  if (!entry || entry.botId !== botId) return null;
  const item = entry.items.find((candidate) => candidate.sendId === sendId);
  return item ? { ...(item.modification ? { modification: true } : {}), id: item.messageId, text: item.text, queuedAt: item.queuedAt, replyToId: item.replyToId, ...(item.reason ? { reason: item.reason } : {}), ...(item.blockedBy ? { blockedBy: item.blockedBy } : {}) } : null;
}

/** Whose waiting line this is, or null when nothing waits under that id. */
export function queuedSteerSender(botId: string, threadId: string, queueId: string): { sender?: ResolvedSender } | null {
  const item = queues.get(threadId)?.botId === botId ? queues.get(threadId)!.items.find((candidate) => candidate.messageId === queueId) : undefined;
  if (!item) return null;
  return item.sender ? { sender: item.sender } : {};
}

export function queuedSteerSenders(botId: string, threadId: string): Array<{ queueId: string; sender?: ResolvedSender }> | null {
  const entry = queues.get(threadId);
  if (!entry || entry.botId !== botId) return null;
  const visible = entry.items.filter((item) => !item.rowId);
  if (!visible.length) return null;
  return visible.map((item) => (item.sender ? { queueId: item.messageId, sender: item.sender } : { queueId: item.messageId }));
}

export function reorderSteeredMessages(botId: string, threadId: string, orderedIds: readonly string[]): boolean {
  const entry = queues.get(threadId);
  if (!entry || entry.botId !== botId || !orderedIds.length) return false;
  const hidden = entry.items.filter((item) => Boolean(item.rowId));
  const visible = entry.items.filter((item) => !item.rowId);
  const byId = new Map(visible.map((item) => [item.messageId, item]));
  const seen = new Set<string>();
  const front: QueueEntry["items"] = [];
  for (const id of orderedIds) {
    if (seen.has(id)) return false;
    const item = byId.get(id);
    if (!item) return false;
    seen.add(id);
    front.push(item);
  }
  const rest = visible.filter((item) => !seen.has(item.messageId));
  const items = [...hidden, ...front, ...rest];
  reorderChatFollowups("bot", botId, threadId, items.map((item) => item.messageId));
  queues.set(threadId, { botId: entry.botId, items });
  changed();
  return true;
}

export function cancelSteeredMessage(botId: string, messageId: string, expectedThreadId?: string): boolean {
  for (const [threadId, entry] of queues) {
    if (entry.botId !== botId || (expectedThreadId !== undefined && threadId !== expectedThreadId)) continue;
    const items = entry.items.filter((item) => item.messageId !== messageId);
    if (items.length === entry.items.length) continue;
    settleChatFollowups([messageId], "cancelled");
    if (items.length === 0) queues.delete(threadId);
    else queues.set(threadId, { botId: entry.botId, items });
    changed();
    return true;
  }
  return false;
}

/** Tells the model something with a line that already waits: `note` goes after the person's words, never on their chip or row. */
export function noteQueuedMessage(threadId: string, queueId: string, note: string): void {
  const item = queues.get(threadId)?.items.find((candidate) => candidate.messageId === queueId);
  if (item) item.prompt = `${item.prompt}\n\n${note}`;
}

const steering = new Map<string, number>();

/** An engine may never answer a steer: the queue then goes on without the lines in flight. */
export const STEER_HOLD_MS = 30_000;

/** Runs `steer` with the thread's queue held back: a turn that ends meanwhile would run a command that stayed behind ahead of
 * the lines in flight. The caller drains the queue after; `drain` runs it when no answer came in STEER_HOLD_MS. */
export async function withQueueHeldBack<T>(threadId: string, drain: () => void, steer: () => Promise<T>): Promise<T> {
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    const left = steering.get(threadId)! - 1;
    if (left) steering.set(threadId, left);
    else steering.delete(threadId);
  };
  steering.set(threadId, (steering.get(threadId) ?? 0) + 1);
  const late = setTimeout(() => { release(); drain(); }, STEER_HOLD_MS);
  late.unref?.();
  try { return await steer(); } finally {
    clearTimeout(late);
    release();
  }
}

/** The entry leaves first, so a racing settle cannot also dispatch these words; the caller must restore or settle it.
 * Lines that `stays` picks keep waiting in the queue; when it picks every line, `items` is empty and nothing left. */
export function holdSteeredQueue(botId: string, threadId: string, queueId: string,
  stays: (item: QueueEntry["items"][number]) => boolean = () => false): HeldSteerQueue | null {
  const entry = queues.get(threadId);
  if (!entry || entry.botId !== botId || !entry.items.some((item) => item.messageId === queueId)) return null;
  const order = entry.items.map((item) => item.messageId);
  const staying = entry.items.filter(stays), items = entry.items.filter((item) => !staying.includes(item));
  if (!items.length) return { botId, threadId, items, order };
  settleChatFollowups(items.map((item) => item.messageId), "dispatching");
  if (staying.length) queues.set(threadId, { botId, items: staying });
  else queues.delete(threadId);
  changed();
  return { botId, threadId, items, order };
}

export function restoreHeldSteeredQueue(held: HeldSteerQueue): void {
  if (!held.items.length) return;
  const existing = queues.get(held.threadId);
  if (existing && existing.botId !== held.botId) throw new Error("queued task belongs to another bot");
  settleChatFollowups(held.items.map((item) => item.messageId), "pending");
  const place = (item: QueueEntry["items"][number]) => {
    const at = held.order.indexOf(item.messageId);
    return at < 0 ? held.order.length : at;
  };
  queues.set(held.threadId, {
    botId: held.botId,
    items: existing ? [...held.items, ...existing.items].sort((a, b) => place(a) - place(b)) : held.items,
  });
  changed();
}

export function settleHeldSteeredQueue(held: HeldSteerQueue): void {
  settleChatFollowups(held.items.map((item) => item.messageId), null);
}

export function _queuedCount(threadId: string): number {
  return queues.get(threadId)?.items.length ?? 0;
}
