// What each bot in a room meeting brings to it from its other conversations: first what waits on the person, then what
// is merely pending. Security invariant: an item is told in the meeting only when its own thread passes the rule the
// recent-work brief follows for that meeting thread (`reaches`), checked before anything is counted, shown or written,
// and an item whose thread is unknown is dropped.
import type { MeetingRecord } from "./room-meetings.ts";

export interface OpenItem {
  threadId: string;
  text: string;
  at: number;
  needsYou: boolean;
}

export interface OpenItemSources {
  /** Unanswered question and approval cards, with the bot that raised them; `copyOf` marks a copy of another. */
  cards(): ReadonlyArray<{ threadId: string; messageId?: string; botId: string | null; title: string; at: number; copyOf: string | null }>;
  /** Work handed to the bot that waits on a person. */
  parked(botId: string): ReadonlyArray<{ threadId: string; text: string; at: number }>;
  /** The bot's scheduled runs that wait on a person's answer. */
  routinesWaiting(botId: string): ReadonlyArray<{ threadId?: string; text: string; at: number }>;
  /** What the bot is watching for or will come back to: pending, nothing for the person to answer. */
  pending(botId: string): ReadonlyArray<{ threadId: string; text: string; at: number }>;
  reaches(meetingThreadId: string, sourceThreadId: string): boolean;
  title(threadId: string): string | undefined;
  redact(text: string): string;
  now?(): number;
}

const ITEMS_MAX = 6;
const ITEM_CHARS = 150;
const PROMPT_CHARS = 1_200;
const PENDING_DAYS = 7;

const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** The bot's items for this meeting, what needs the person first, each told only where it may be. */
export function meetingOpenItems(sources: OpenItemSources, meetingThreadId: string, botId: string): OpenItem[] {
  const now = sources.now?.() ?? Date.now();
  const allowed = (threadId: string | undefined): threadId is string => Boolean(threadId) && threadId !== meetingThreadId && sources.reaches(meetingThreadId, threadId!);
  const where = (threadId: string, text: string) => {
    const title = sources.title(threadId);
    return oneLine(sources.redact(title ? `In "${title}": ${text}` : text), ITEM_CHARS);
  };
  const needs: OpenItem[] = [];
  for (const card of sources.cards()) {
    if (card.botId !== botId || card.copyOf || !allowed(card.threadId)) continue;
    needs.push({ threadId: card.threadId, text: where(card.threadId, card.title), at: card.at, needsYou: true });
  }
  for (const parked of sources.parked(botId)) if (allowed(parked.threadId)) needs.push({ threadId: parked.threadId, text: where(parked.threadId, parked.text), at: parked.at, needsYou: true });
  for (const run of sources.routinesWaiting(botId)) if (allowed(run.threadId)) needs.push({ threadId: run.threadId, text: where(run.threadId, run.text), at: run.at, needsYou: true });
  const seen = new Set<string>();
  const unique = needs.sort((a, b) => b.at - a.at).filter((item) => !seen.has(item.text) && seen.add(item.text));
  const cutoff = now - PENDING_DAYS * 24 * 60 * 60_000;
  const pending = sources.pending(botId)
    .filter((item) => item.at >= cutoff && allowed(item.threadId))
    .sort((a, b) => b.at - a.at)
    .map((item) => ({ threadId: item.threadId, text: where(item.threadId, item.text), at: item.at, needsYou: false }))
    .filter((item) => !seen.has(item.text) && seen.add(item.text));
  return [...unique, ...pending].slice(0, ITEMS_MAX);
}

/** The bot's system-prompt part for a meeting turn; empty when it has nothing open. */
export function meetingOpenItemsPrompt(items: readonly OpenItem[]): string {
  if (!items.length) return "";
  const needs = items.filter((item) => item.needsYou).map((item) => `- ${item.text}`);
  const pending = items.filter((item) => !item.needsYou).map((item) => `- ${item.text}`);
  const lines = [
    "\n\nYour open items from your other conversations. Bring one up when you are asked where your work stands or when it blocks what is being discussed. The person answers each in its own conversation, not in this meeting, so tell them where it waits.",
    ...(needs.length ? ["Waiting on the person:", ...needs] : []),
    ...(pending.length ? ["Also pending:", ...pending] : []),
  ];
  let text = "";
  for (const line of lines) {
    if (text.length + line.length + 1 > PROMPT_CHARS) break;
    text += (text ? "\n" : "") + line;
  }
  return text;
}

/** How many items wait on the person, per bot: the seats' "Has something for you". */
export function meetingOpenItemCounts(sources: OpenItemSources, meeting: MeetingRecord, botIds: readonly string[]): Record<string, number> {
  return Object.fromEntries(botIds.map((botId) => [botId, meetingOpenItems(sources, meeting.threadId, botId).filter((item) => item.needsYou).length]).filter(([, count]) => count));
}
