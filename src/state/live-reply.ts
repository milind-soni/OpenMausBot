// A bot's reply as it streams: each thread's assistant text deltas, keyed by the message id the server streams them
// under and held outside the app reducer, so a delta re-renders only the transcript that shows that thread. A streamed
// item stays drawn until the transcript holds the message saved under the same id, so the saved bubble replaces it in
// the same commit.
import { createContext, useCallback, useEffect, useMemo, useSyncExternalStore } from "react";

import type { RuntimeEvent } from "../../shared/runtime-events";
import { isClientCancellation } from "../../shared/client-cancel";
import { redactSecretsInText } from "../../shared/redact";
import { isPureLeakedSystemHarnessMessage } from "../../shared/system-message-guard";
import { nextPacedLength, PACE_BURST_CHARS, PACE_STALE_FRAME_MS, wordBoundary } from "@/lib/stream-pacer";
import { reducedMotion } from "@/components/MenuMotion";
import type { Message } from "@/state/store";

export interface LiveReplyItem {
  key: string;
  /** The message id the server streamed it under; absent from a server older than item ids. */
  itemId?: string;
  turnId?: string;
  /** A room reply: the member whose words these are. */
  botId?: string;
  text: string;
  at: number;
  /** The engine finished the item; its saved message is on its way. */
  done: boolean;
  /** The message the server saved the item as. */
  savedAs?: string;
}

interface ThreadReplies {
  items: readonly LiveReplyItem[];
  /** Deltas were missed (a stream gap or a Stop): later ones of the same item would draw a reply without its start. */
  skipping: boolean;
}

/** True around a reply still streaming in: its actions wait for it to finish. */
export const StreamingReplyContext = createContext(false);

const LIVE_ID = "live:";
const MAX_THREADS = 200;
const MAX_SEEN_EVENTS = 4096;
const MAX_STREAMED = 500;
/** A backstop: a thread nobody has on screen settles nothing, and a turn's start already drops the turns before it. */
const MAX_ITEMS = 32;
const EMPTY: readonly LiveReplyItem[] = [];
const threads = new Map<string, ThreadReplies>();
const listeners = new Map<string, Set<() => void>>();
const seenEvents = new Set<string>();
const streamed = new Set<string>();
/** Set when the stream restarted without the frames it missed; a thread then draws deltas only after its next item or
 * turn boundary, since any item open across the gap lost its start. */
let gapped = false;
const boundarySinceGap = new Set<string>();
const shapes = new Map<string, { items: readonly LiveReplyItem[]; shapes: readonly LiveRowShape[] }>();

function put(threadId: string, next: ThreadReplies): void {
  const current = threads.get(threadId);
  if (current && current.items === next.items && current.skipping === next.skipping) return;
  if (next.items.length > MAX_ITEMS) next = { ...next, items: next.items.slice(-MAX_ITEMS) };
  threads.delete(threadId);
  if (next.items.length || next.skipping) threads.set(threadId, next);
  if (threads.size > MAX_THREADS) threads.delete(threads.keys().next().value!);
  if ((current?.items ?? EMPTY) === next.items) return;
  pace(threadId, current?.items ?? EMPTY, next.items);
  notify(threadId);
}

function notify(threadId: string): void {
  for (const listener of Array.from(listeners.get(threadId) ?? [])) listener();
}

// A burst (one delta of many words) is drawn over a few frames instead of at once; steady deltas are drawn as they
// come. Kept here, beside the items, so only rows that show a live reply see it and a settled row pays nothing.
/** Per thread, per item key: how much of the item's text is drawn while it catches up with a burst. */
const pacing = new Map<string, Map<string, number>>();
const pacedViews = new Map<string, { items: readonly LiveReplyItem[]; version: number; view: readonly LiveReplyItem[] }>();
let paceVersion = 0;
let paceFrame = 0;
let paceAt = 0;

const canPace = () => typeof requestAnimationFrame === "function" && typeof document !== "undefined" && !document.hidden && !reducedMotion();

function pace(threadId: string, before: readonly LiveReplyItem[], after: readonly LiveReplyItem[]): void {
  const held = pacing.get(threadId);
  let able: boolean | undefined;
  for (const item of after) {
    const goal = wordBoundary(item.text, item.done);
    const shown = held?.get(item.key);
    if (item.done || item.savedAs !== undefined) {
      held?.delete(item.key);
    } else if (shown !== undefined) {
      if (shown >= goal || !(able ??= canPace())) held!.delete(item.key);
    } else {
      const previous = before.find((one) => one.key === item.key);
      const from = previous ? wordBoundary(previous.text, previous.done) : 0;
      if (goal - from <= PACE_BURST_CHARS || !(able ??= canPace())) continue;
      const first = nextPacedLength(from, item.text, goal, 1000 / 60);
      if (first >= goal) continue;
      const map = held ?? new Map<string, number>();
      map.set(item.key, first);
      pacing.set(threadId, map);
    }
  }
  for (const key of held?.keys() ?? []) if (!after.some((item) => item.key === key)) held!.delete(key);
  if (held && !held.size) pacing.delete(threadId);
  paceVersion += 1;
  if (pacing.size && !paceFrame) {
    paceAt = performance.now();
    paceFrame = requestAnimationFrame(paceTick);
  }
}

function paceTick(now: number): void {
  paceFrame = 0;
  const dt = now - paceAt;
  paceAt = now;
  const flush = dt > PACE_STALE_FRAME_MS || !canPace();
  for (const [threadId, held] of Array.from(pacing)) {
    const items = threads.get(threadId)?.items ?? EMPTY;
    const watched = Boolean(listeners.get(threadId)?.size);
    for (const [key, shown] of Array.from(held)) {
      const item = items.find((one) => one.key === key);
      const goal = item ? wordBoundary(item.text, item.done) : 0;
      const next = item && watched && !flush ? nextPacedLength(shown, item.text, goal, dt) : goal;
      if (next >= goal) held.delete(key);
      else held.set(key, next);
    }
    if (!held.size) pacing.delete(threadId);
    paceVersion += 1;
    if (watched) notify(threadId);
  }
  if (pacing.size) paceFrame = requestAnimationFrame(paceTick);
}

function stopPacing(): void {
  if (paceFrame) cancelAnimationFrame(paceFrame);
  paceFrame = 0;
  pacing.clear();
  pacedViews.clear();
}

/** The thread's items as its live rows draw them: the same array as `liveReplies` unless a burst is being drawn. */
function pacedReplies(threadId: string): readonly LiveReplyItem[] {
  const items = liveReplies(threadId);
  const held = pacing.get(threadId);
  if (!held) {
    pacedViews.delete(threadId);
    return items;
  }
  const cached = pacedViews.get(threadId);
  if (cached?.items === items && cached.version === paceVersion) return cached.view;
  const view = items.map((item) => {
    const shown = held.get(item.key);
    return shown === undefined ? item : { ...item, text: item.text.slice(0, shown) };
  });
  pacedViews.set(threadId, { items, version: paceVersion, view });
  return view;
}

function pacedItem(threadId: string, rowId: string): LiveReplyItem | undefined {
  return pacedReplies(threadId).find((item) => `${LIVE_ID}${item.key}` === rowId);
}

function firstSeen(eventId: string): boolean {
  if (seenEvents.has(eventId)) return false;
  seenEvents.add(eventId);
  if (seenEvents.size > MAX_SEEN_EVENTS) seenEvents.delete(seenEvents.values().next().value!);
  return true;
}

const isSaved = (item: LiveReplyItem) => item.savedAs !== undefined;
const sameTurn = (item: LiveReplyItem, turnId: string | undefined) => !turnId || !item.turnId || item.turnId === turnId;
const kept = (items: readonly LiveReplyItem[], keep: (item: LiveReplyItem) => boolean) => {
  const next = items.filter(keep);
  return next.length === items.length ? items : next;
};
const isTurnEnd = (event: RuntimeEvent) =>
  event.type === "turn.completed" || event.type === "cap.exhausted" || event.type === "session.exited" ||
  (event.type === "runtime.error" && event.terminal === true);

/** One live runtime frame. A frame seen before (a resumed stream replaying it) changes nothing. */
export function noteLiveReplyEvent(event: RuntimeEvent): void {
  const { threadId } = event;
  const current = threads.get(threadId) ?? { items: EMPTY, skipping: false };
  const { items } = current;
  if (event.type === "content.delta") {
    if (event.streamKind !== "assistant_text" || !event.delta || !firstSeen(event.eventId) || current.skipping) return;
    if (gapped && !boundarySinceGap.has(threadId)) return;
    const at = event.itemId ? items.findIndex((item) => item.itemId === event.itemId) : legacyOpen(items, event.turnId);
    const growing = items[at];
    if (growing) {
      if (!growing.done) put(threadId, { ...current, items: items.map((item, index) => index === at ? { ...item, text: item.text + event.delta, ...(event.botId ? { botId: event.botId } : {}) } : item) });
      return;
    }
    // The server opens a message only once the one before it is over: an earlier one still open never completes.
    const fresh: LiveReplyItem = { key: event.itemId ?? event.eventId, ...(event.itemId ? { itemId: event.itemId } : {}),
      ...(event.turnId ? { turnId: event.turnId } : {}), ...(event.botId ? { botId: event.botId } : {}), text: event.delta, at: Date.now(), done: false };
    put(threadId, { ...current, items: [...kept(items, (item) => item.done), fresh] });
  } else if (event.type === "item.completed" && event.itemType === "assistant_text") {
    if (!firstSeen(event.eventId)) return;
    if (gapped) boundarySinceGap.add(threadId);
    const at = event.itemId ? items.findIndex((item) => item.itemId === event.itemId) : legacyOpen(items, event.turnId);
    const next = at >= 0 && !items[at]!.done ? items.map((item, index) => index === at ? { ...item, text: event.text, done: true } : item) : items;
    put(threadId, { items: next, skipping: false });
  } else if (event.type === "item.started" && event.itemType === "tool") {
    if (gapped) boundarySinceGap.add(threadId);
  } else if (event.type === "turn.started") {
    if (gapped) boundarySinceGap.add(threadId);
    // The turns before this one are over: their saved messages are in the thread's transcript by now, drawn or not.
    put(threadId, { items: kept(items, (item) => isSaved(item) && event.turnId !== undefined && item.turnId === event.turnId), skipping: false });
  } else if (isTurnEnd(event)) {
    if (gapped) boundarySinceGap.add(threadId);
    put(threadId, { items: kept(items, isSaved), skipping: false });
  }
}

/** A server older than item ids sends none: its words build the last open item of the turn until one completes. */
function legacyOpen(items: readonly LiveReplyItem[], turnId: string | undefined): number {
  const last = items.length - 1;
  const open = items[last];
  return open && !open.itemId && !open.done && sameTurn(open, turnId) ? last : -1;
}

/** A message frame: the reply saved from the item that streamed under its `itemId` (or, from an older server, the
 * first finished item of its turn) is now that message. */
export function noteLiveReplyMessage(threadId: string, message: (Pick<Message, "id" | "role" | "kind" | "turnId"> & { itemId?: string }) | undefined): void {
  if (!message || message.role !== "bot" || message.kind !== "text") return;
  const current = threads.get(threadId);
  if (!current || current.items.some((item) => item.savedAs === message.id)) return;
  const index = message.itemId
    ? current.items.findIndex((item) => item.itemId === message.itemId)
    : current.items.findIndex((item) => !item.itemId && item.done && item.savedAs === undefined && sameTurn(item, message.turnId));
  if (index < 0) return;
  streamed.add(message.id);
  if (streamed.size > MAX_STREAMED) streamed.delete(streamed.values().next().value!);
  const items = current.items.map((item, at) => at === index ? { ...item, savedAs: message.id } : item);
  put(threadId, { ...current, items });
}

/** The person pressed Stop: what streamed so far stays as it is and grows no more. An engine that keeps the words a
 * Stop cut short completes the item and its saved message takes its place; otherwise the turn's end removes it. */
export function stopLiveReply(threadId: string): void {
  put(threadId, { items: threads.get(threadId)?.items ?? EMPTY, skipping: true });
  if (pacing.delete(threadId)) {
    paceVersion += 1;
    notify(threadId);
  }
}

/** The live stream restarted without the frames it missed: no thread's open item can be completed from here. */
export function forgetLiveReplies(): void {
  gapped = true;
  boundarySinceGap.clear();
  for (const [threadId, current] of Array.from(threads)) {
    put(threadId, { ...current, items: kept(current.items, isSaved) });
  }
}

/** Whether words of the thread's stream were missed: a reply that was open then can still be saved. */
export function liveRepliesLost(threadId: string): boolean {
  return gapped && !boundarySinceGap.has(threadId);
}

/** Drops the items the transcript now draws as saved messages. */
export function settleLiveReplies(threadId: string, keys: readonly string[]): void {
  const current = threads.get(threadId);
  if (!current || !keys.length) return;
  put(threadId, { ...current, items: kept(current.items, (item) => !keys.includes(item.key)) });
}

export function liveReplies(threadId: string | null | undefined): readonly LiveReplyItem[] {
  return (threadId && threads.get(threadId)?.items) || EMPTY;
}

/** Whether the thread draws a streamed reply, or one waiting for its saved message to take its place. */
export function hasLiveReply(threadId: string | null | undefined): boolean {
  const items = liveReplies(threadId);
  let has = itemsShown.get(items);
  if (has === undefined) itemsShown.set(items, (has = items.some((item) => shownText(item).trim() !== "")));
  return has;
}

/** A saved message that replaced a streamed bubble: it is already on screen, so it does not play in. */
export function streamedReply(messageId: string): boolean {
  return messageId.startsWith(LIVE_ID) || streamed.has(messageId);
}

export function isLiveReply(message: Pick<Message, "id">): boolean {
  return message.id.startsWith(LIVE_ID);
}

/** What a streaming item shows. The last word waits for the space after it, so a secret is masked whole or not shown. */
export function liveReplyText(item: Pick<LiveReplyItem, "text" | "done">): string {
  const text = item.text.slice(0, wordBoundary(item.text, item.done));
  return isClientCancellation(text) ? "" : redactSecretsInText(text);
}

const shownTexts = new WeakMap<LiveReplyItem, string>();
const itemsShown = new WeakMap<readonly LiveReplyItem[], boolean>();
function shownText(item: LiveReplyItem): string {
  let text = shownTexts.get(item);
  if (text === undefined) shownTexts.set(item, (text = liveReplyText(item)));
  return text;
}

/** Calls `listener` whenever what the thread streams changes. */
export function onLiveReplies(threadId: string | null | undefined, listener: () => void): () => void {
  if (!threadId) return () => {};
  let set = listeners.get(threadId);
  if (!set) listeners.set(threadId, (set = new Set()));
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(threadId);
  };
}

const noSubscription = () => () => {};

/** `row` as drawn now: a live row's words so far, from its thread's stream, said by the speaker its stand-in names; any
 * other row as it is, subscribing to nothing. */
export function useLiveRow(threadId: string, row: Message): Message {
  const live = isLiveReply(row);
  const subscribeLive = useCallback((listener: () => void) => onLiveReplies(threadId, listener), [threadId]);
  const item = useSyncExternalStore(live ? subscribeLive : noSubscription, () => live ? pacedItem(threadId, row.id) : undefined, () => undefined);
  return (item && liveRowOf(item, () => row.from)) || row;
}

export function useHasLiveReply(threadId: string | null | undefined): boolean {
  return useSyncExternalStore(
    (listener) => onLiveReplies(threadId, listener),
    () => hasLiveReply(threadId),
    () => false,
  );
}

const rowCache = new WeakMap<LiveReplyItem, { text: string; message: Message }>();
const sameSpeaker = (a: Message["from"], b: Message["from"]) =>
  a === b || (a !== undefined && b !== undefined && a.botId === b.botId && a.name === b.name && a.color === b.color);

/** Who a room's live row names: the member the server says speaks it, else (a server that does not say) `speakingNow`. */
export type LiveSpeaker = (botId: string | undefined) => Message["from"] | undefined;
type RoomMember = { id: string; name: string; color: NonNullable<Message["from"]>["color"] };

/** The speaker resolver for a room's members; one per members list and current speaker, so rows keep their identity. */
export function roomLiveSpeaker(members: readonly RoomMember[], speakingNow?: string | null): LiveSpeaker {
  return (botId) => {
    const member = members.find((bot) => bot.id === (botId ?? speakingNow));
    return member ? { botId: member.id, name: member.name, color: member.color } : undefined;
  };
}

type Drawable = Pick<LiveReplyItem, "key" | "itemId" | "savedAs">;

/** The rows `entries` draw after `transcript`'s own: an entry whose saved message `transcript` holds draws nothing, so
 * the two never show together. */
function drawnAfter<T extends Drawable>(entries: readonly T[], transcript: readonly (Pick<Message, "id"> & { itemId?: string })[], row: (entry: T) => Message | null): { rows: Message[]; settled: string[] } {
  const rows: Message[] = [];
  const settled: string[] = [];
  const ids = new Set<string>(), itemIds = new Set<string>();
  for (const message of transcript) {
    ids.add(message.id);
    if (message.itemId !== undefined) itemIds.add(message.itemId);
  }
  for (const entry of entries) {
    if ((entry.itemId !== undefined && itemIds.has(entry.itemId)) || (entry.savedAs !== undefined && ids.has(entry.savedAs))) {
      settled.push(entry.key);
      continue;
    }
    const drawn = row(entry);
    if (drawn) rows.push(drawn);
  }
  return { rows, settled };
}

function liveRowOf(item: LiveReplyItem, speaker?: LiveSpeaker): Message | null {
  const text = shownText(item);
  if (!text.trim()) return null;
  const from = speaker?.(item.botId);
  let row = rowCache.get(item);
  if (!row || row.text !== text || !sameSpeaker(row.message.from, from)) {
    row = { text, message: { id: `${LIVE_ID}${item.key}`, role: "bot", kind: "text", text, at: item.at, ...(item.itemId ? { itemId: item.itemId } : {}), ...(item.turnId ? { turnId: item.turnId } : {}), ...(from ? { from } : {}) } };
    rowCache.set(item, row);
  }
  return row.message;
}

/** The transcript rows the live items draw, after `transcript`'s own. */
export function liveReplyRows(items: readonly LiveReplyItem[], transcript: readonly (Pick<Message, "id"> & { itemId?: string })[], speaker?: LiveSpeaker): { rows: Message[]; settled: string[] } {
  return drawnAfter(items, transcript, (item) => liveRowOf(item, speaker));
}

/** `windowed` (a slice of the whole `transcript`) with `drawn` after it. An item is matched against the whole transcript,
 * so one saved outside the window is not drawn again; and live rows follow the newest message, so a window that stops
 * short of it (scrolled back, or opened at a found or pinned message) draws none. */
function windowWith(drawn: { rows: Message[]; settled: string[] }, windowed: Message[], transcript: readonly Message[]): { rows: Message[]; settled: string[] } {
  const atEnd = windowed.at(-1)?.id === transcript.at(-1)?.id;
  return { rows: atEnd && drawn.rows.length ? [...windowed, ...drawn.rows] : windowed, settled: drawn.settled };
}

/** The rows a transcript window draws: `windowed`, then the live items. */
export function withLiveRows(items: readonly LiveReplyItem[], windowed: Message[], transcript: readonly Message[], speaker?: LiveSpeaker): { rows: Message[]; settled: string[] } {
  if (!items.length) return { rows: windowed, settled: [] };
  return windowWith(liveReplyRows(items, transcript, speaker), windowed, transcript);
}

/** A live item as the transcript's layout sees it: everything but its words, which change nothing there except whether
 * the row shows at all and whether it is only a leaked harness message, which a transcript hides. */
interface LiveRowShape extends Drawable {
  turnId?: string;
  botId?: string;
  at: number;
  shown: boolean;
  /** The words when they are only a leaked harness message, else "". */
  harness: string;
}

const NO_SHAPES: readonly LiveRowShape[] = [];
const sameShape = (a: LiveRowShape, b: LiveRowShape) =>
  a.key === b.key && a.itemId === b.itemId && a.savedAs === b.savedAs && a.turnId === b.turnId && a.botId === b.botId && a.at === b.at && a.shown === b.shown && a.harness === b.harness;

function shapeOf(item: LiveReplyItem): LiveRowShape {
  const text = shownText(item);
  return { key: item.key, itemId: item.itemId, savedAs: item.savedAs, turnId: item.turnId, botId: item.botId, at: item.at, shown: text.trim() !== "", harness: isPureLeakedSystemHarnessMessage(text) ? text : "" };
}

/** The thread's live rows as shapes, the same array for as long as no shape changes: a new word keeps it. */
function liveRowShapes(threadId: string): readonly LiveRowShape[] {
  const items = liveReplies(threadId);
  const cached = shapes.get(threadId);
  if (cached?.items === items) return cached.shapes;
  if (!items.length) {
    shapes.delete(threadId);
    return NO_SHAPES;
  }
  const previous = cached?.shapes ?? NO_SHAPES;
  let changed = items.length !== previous.length;
  const next = items.map((item, at) => {
    const shape = shapeOf(item), before = previous[at];
    if (before && sameShape(before, shape)) return before;
    changed = true;
    return shape;
  });
  shapes.delete(threadId);
  shapes.set(threadId, { items, shapes: changed ? next : previous });
  if (shapes.size > MAX_THREADS) shapes.delete(shapes.keys().next().value!);
  return changed ? next : previous;
}

const standIns = new WeakMap<LiveRowShape, Message>();
function standInFor(shape: LiveRowShape, speaker?: LiveSpeaker): Message | null {
  if (!shape.shown) return null;
  const from = speaker?.(shape.botId);
  let row = standIns.get(shape);
  if (!row || !sameSpeaker(row.from, from)) standIns.set(shape, (row = { id: `${LIVE_ID}${shape.key}`, role: "bot", kind: "text", text: shape.harness, at: shape.at, ...(shape.itemId ? { itemId: shape.itemId } : {}), ...(shape.turnId ? { turnId: shape.turnId } : {}), ...(from ? { from } : {}) }));
  return row;
}

/** The `windowed` rows of `transcript` with the thread's live rows after them, for a list that must not draw again for
 * each word: each live row is a stand-in without its words, which change only when a live row starts, settles or ends;
 * the row's bubble draws the words with `useLiveRow`. In a room, `speaker` names each live row's member. */
export function useLiveTranscriptLayout(threadId: string, windowed: Message[], transcript: readonly Message[], speaker?: LiveSpeaker): Message[] {
  const subscribeThread = useCallback((listener: () => void) => onLiveReplies(threadId, listener), [threadId]);
  const shown = useSyncExternalStore(subscribeThread, () => liveRowShapes(threadId), () => NO_SHAPES);
  const live = useMemo(
    () => shown.length ? windowWith(drawnAfter(shown, transcript, (shape) => standInFor(shape, speaker)), windowed, transcript) : { rows: windowed, settled: [] },
    [shown, windowed, transcript, speaker],
  );
  useEffect(() => settleLiveReplies(threadId, live.settled), [threadId, live.settled]);
  return live.rows;
}

/** Tests only. */
export function resetLiveReplies(): void {
  stopPacing();
  threads.clear();
  seenEvents.clear();
  streamed.clear();
  gapped = false;
  boundarySinceGap.clear();
  shapes.clear();
}
