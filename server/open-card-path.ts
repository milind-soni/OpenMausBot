import type { PathRow } from "../shared/person-wait.ts";
import { CARD_KINDS, cardsSinceSql, prepared, readStoredActiveLeaf, threadsWithCardsSince } from "./message-db.ts";
import type { Message } from "./store.ts";
import { approxBytes, type ThreadCache } from "./thread-cache.ts";
import { lastMessageId } from "./thread-history.ts";

/** What judging an open card reads of a message, so a kept branch holds no tool output or pictures. */
export type JudgedRow = PathRow & Pick<Message, "automation">;

const judged = ({ id, at, role, kind, text, card, secret, signIn, connector, from, inbox, peerAsk, relayed, via, automated, replyToId, turnSucceeded, digest, automation }: Message): JudgedRow =>
  ({ id, at, role, kind, text, card, secret, signIn, connector, from, inbox, peerAsk, relayed, via, automated, replyToId, turnSucceeded, digest, automation });

/** The newest rows of a visible branch, oldest first; `whole` when they start at its first message, `bytes` as approxBytes
 * counts them. */
export interface OpenCardPath { rows: readonly JudgedRow[]; whole: boolean; bytes: number }

const FIRST_PAGE = 8;
const LARGEST_PAGE = 512;
const EARLIER_ROWS = "SELECT rowid, json FROM messages WHERE thread_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT ?";

/** Null when following parents from newer rows to older ones cannot give the branch: a message stored before parents
 * were, a parent stored after its child, or one that is missing. Null too as soon as the rows pass `maxBytes`, so the
 * whole transcript, read instead, repeats little of it. */
function readBackTo(threadId: string, messageIds: readonly string[], maxBytes: number): OpenCardPath | null {
  let next: string | null | undefined = readStoredActiveLeaf(threadId) || lastMessageId(threadId);
  if (!next) return null;
  const sought = new Set(messageIds);
  const newestFirst: JudgedRow[] = [];
  let before = Number.MAX_SAFE_INTEGER, bytes = 0;
  for (let limit = FIRST_PAGE; next && sought.size; limit = Math.min(limit * 2, LARGEST_PAGE)) {
    const page = prepared(EARLIER_ROWS).all(threadId, before, limit) as Array<{ rowid: number; json: string }>;
    if (!page.length) return null;
    for (const { json } of page) {
      const message = JSON.parse(json) as Message;
      if (message.parentId === undefined) return null;
      if (message.id !== next) continue;
      const row = judged(message);
      bytes += approxBytes(row);
      if (bytes > maxBytes) return null;
      newestFirst.push(row);
      sought.delete(message.id);
      next = message.parentId;
      if (!next || !sought.size) break;
    }
    before = page.at(-1)!.rowid;
  }
  return { rows: newestFirst.reverse(), whole: !next, bytes };
}

function holdsAll(rows: readonly JudgedRow[], messageIds: readonly string[]): boolean {
  const held = new Set(rows.map((row) => row.id));
  return messageIds.every((id) => held.has(id));
}

/** The newest rows of a conversation's visible branch, back at least to each of `messageIds` that is on it. Null when the
 * transcript is loaded already, only the whole of it can say, or there is no room to keep the branch: the transcript stays in
 * memory where the branch would be read again on every look. */
export function openCardPath(threads: ThreadCache, threadId: string, messageIds: readonly string[]): readonly JudgedRow[] | null {
  if (threads.get(threadId)) return null;
  if (!messageIds.length) return [];
  const kept = threads.keptPath(threadId);
  if (kept && (kept.whole || holdsAll(kept.rows, messageIds))) return kept.rows;
  const path = readBackTo(threadId, messageIds, threads.roomForPath(threadId));
  return path && threads.keepPath(threadId, path) ? path.rows : null;
}

/** The rows threadsWithCardsSince finds its conversations by, a settled secret, sign-in or connector card included. */
export function cardRowsSince(since: number): Map<string, Message[]> {
  const byThread = new Map<string, Message[]>();
  for (const row of prepared(cardsSinceSql("thread_id AS threadId, json")).all(since, since, since) as Array<{ threadId: string; json: string }>) {
    const rows = byThread.get(row.threadId) ?? [];
    rows.push(JSON.parse(row.json) as Message);
    byThread.set(row.threadId, rows);
  }
  return byThread;
}

export const SIGN_IN_ROWS_SQL = `SELECT thread_id AS threadId, json FROM messages INDEXED BY messages_cards_at WHERE ${CARD_KINDS} AND kind = 'signin' ORDER BY at`;

/** Every sign-in card, however old, of the conversations threadsWithCardsSince finds. */
export function signInCardsSince(since: number): Map<string, Message[]> {
  const byThread = new Map<string, Message[]>(threadsWithCardsSince(since).map((threadId) => [threadId, []]));
  const cards = byThread.size ? prepared(SIGN_IN_ROWS_SQL).all() as Array<{ threadId: string; json: string }> : [];
  for (const { threadId, json } of cards) byThread.get(threadId)?.push(JSON.parse(json) as Message);
  return byThread;
}

/** The ids of `cards` by conversation. */
export function idsByThread(cards: Iterable<{ threadId: string; id: string }>): Map<string, string[]> {
  const byThread = new Map<string, string[]>();
  for (const { threadId, id } of cards) {
    const ids = byThread.get(threadId);
    if (ids) ids.push(id);
    else byThread.set(threadId, [id]);
  }
  return byThread;
}
