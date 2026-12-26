// A conversation's visible branch from its newest message back, read only as far as somebody goes: whether a person has
// something unread is nearly always settled by the last lines, and a Team Cloud's first page asks it of every conversation
// they see (host/room-reads.ts). Held in memory only, so a restart, a restore or another version finds nothing to repair.
import { ROOM_THREAD_LATEST_CHARS, serverPrompt, type RoomSaid } from "../shared/room-threads.ts";
import type { WireMessage } from "../shared/wire.ts";
import { isReply } from "./held-unread.ts";
import { prepared, readStoredActiveLeaf } from "./message-db.ts";
import type { Message } from "./store.ts";
import type { ThreadCache } from "./thread-cache.ts";
import { lastMessageId } from "./thread-history.ts";

export type PathMessage = { id: string; role: string; kind?: string; at?: number; parentId?: string | null } & Partial<Pick<WireMessage, "text" | "from" | "sender" | "origin" | "via" | "relayed" | "peerAsk" | "aside" | "reaction" | "attachments" | "turnId" | "turnTerminal">>;

/** A person's own words in a room, not what the server or a bot put in their place. */
export const personSaid = (message: PathMessage): boolean =>
  message.role === "user" && (message.kind ?? "text") === "text" && !message.peerAsk && !message.aside && !message.reaction && !serverPrompt(message);

const botSaid = (message: PathMessage): boolean => message.role === "bot" && message.kind === "text" && (message.turnTerminal === true || !message.turnId);

/** What a message says to somebody who reads the room's line in a list; null when nobody said anything in it. */
function saidIn(message: PathMessage): RoomSaid | null {
  if (!(personSaid(message) || botSaid(message)) || !(message.text?.trim() || message.attachments?.length)) return null;
  const speaker = message.role === "bot" ? { botId: message.from?.botId, name: message.from?.name } : { id: message.sender?.id, name: message.sender?.name };
  return { text: [...(message.text ?? "")].slice(0, ROOM_THREAD_LATEST_CHARS).join(""), at: message.at ?? 0, ...speaker };
}

/** What a person's marks are judged by of one message: no tool output, no picture, not even its words. */
export interface BranchLine {
  id: string;
  at: number;
  /** Its place in the order the conversation's messages were written: one put in before others is later than they are. */
  written: number;
  /** A bot's line the person reads (held-unread.ts). */
  reply: boolean;
  /** Who wrote it, when it is a person's own words. */
  by?: string;
}

/** Where a conversation's messages are: its loaded transcript, or messages.db. */
export interface BranchRows {
  /** The message its visible branch ends on. */
  leaf: string | null | undefined;
  /** A message with its parent, by id, wherever in the conversation it is. */
  row(id: string): { message: PathMessage; written: number; parentId: string | null } | undefined;
  /** A message's time and place in the write order; undefined when the conversation has no such message. */
  find(id: string): { at: number; written: number } | undefined;
  /** How many of all its messages, on the branch or not, are from this time or later. */
  since(at: number): number;
  /** How many of them were written after this place in the write order. */
  writtenAfter(written: number): number;
}

/** Ends a judgement that has read its share of a branch (`within`). */
const READ_ON_LATER = new Error("read on later");

export class BranchEnd {
  private readonly lines: BranchLine[] = [];
  private next: string | null | undefined;
  private mayRead = Number.POSITIVE_INFINITY;
  private newestSaid: RoomSaid | null = null;
  /** What was asked of the whole conversation: it holds as long as this end is kept, and each page asks everybody's again. */
  private readonly answers = new Map<string, unknown>();
  private readonly rows: BranchRows;

  constructor(rows: BranchRows) {
    this.rows = rows;
    this.next = rows.leaf;
  }

  /** The message it ends on, whether or not it was read. */
  get leafId(): string | null | undefined {
    return this.rows.leaf;
  }

  /** The branch's lines, newest first. Like branchPath, a missing message ends it. */
  *[Symbol.iterator](): Generator<BranchLine, void, undefined> {
    for (let index = 0; index < this.lines.length || this.readOne(); index++) yield this.lines[index]!;
  }

  /** The newest thing a person or a bot said on it. */
  said(): RoomSaid | null {
    while (!this.newestSaid && this.readOne());
    return this.newestSaid;
  }

  /** Whether a message is on it. */
  holds(id: string): boolean {
    if (!this.find(id)) return false;
    for (const line of this) if (line.id === id) return true;
    return false;
  }

  find(id: string): { at: number; written: number } | undefined {
    return this.once(`message ${id}`, () => this.rows.find(id));
  }

  since(at: number): number {
    return this.once(`since ${at}`, () => this.rows.since(at));
  }

  writtenAfter(written: number): number {
    return this.once(`after ${written}`, () => this.rows.writtenAfter(written));
  }

  private once<T>(question: string, ask: () => T): T {
    if (!this.answers.has(question)) this.answers.set(question, ask());
    return this.answers.get(question) as T;
  }

  /** Runs a judgement of this branch that may read `lines` more of it. False when it needs more: what it read is kept, so
   * run again it goes on from there. */
  within(lines: number, judge: () => unknown): boolean {
    this.mayRead = lines;
    try {
      judge();
      return true;
    } catch (error) {
      if (error !== READ_ON_LATER) throw error;
      return false;
    } finally {
      this.mayRead = Number.POSITIVE_INFINITY;
    }
  }

  /** About what it holds, counted as thread-cache.ts counts a transcript. */
  get bytes(): number {
    return 200 + (this.lines.length + this.answers.size) * 150 + (this.newestSaid ? 200 + this.newestSaid.text.length : 0);
  }

  private readOne(): boolean {
    if (!this.next) return false;
    if (this.mayRead-- <= 0) throw READ_ON_LATER;
    const found = this.rows.row(this.next);
    this.next = found?.parentId;
    if (!found) return false;
    const { message, written } = found;
    this.lines.push({ id: message.id, at: message.at ?? 0, written, reply: isReply(message), ...(personSaid(message) && message.sender?.id ? { by: message.sender.id } : {}) });
    this.newestSaid ??= saidIn(message);
    return true;
  }
}

/** The rows of a loaded transcript, whose every message names its parent (thread-cache.ts `load`). */
export function loadedRows({ messages, activeLeafId }: { messages: readonly PathMessage[]; activeLeafId: string | null | undefined }): BranchRows {
  // A parent stands before its child, nearly always just before it, and after it only when it was put in there later.
  let below = messages.length;
  const indexOf = (id: string) => {
    for (let index = below - 1; index >= 0; index--) if (messages[index]!.id === id) return index;
    return messages.findIndex((message) => message.id === id);
  };
  return {
    leaf: activeLeafId,
    row(id) {
      const index = indexOf(id), message = messages[index];
      if (!message) return undefined;
      below = index;
      return { message, written: index, parentId: message.parentId ?? null };
    },
    find(id) {
      const index = messages.findLastIndex((message) => message.id === id);
      return index < 0 ? undefined : { at: messages[index]!.at ?? 0, written: index };
    },
    since: (at) => messages.reduce((count, message) => count + ((message.at ?? 0) >= at ? 1 : 0), 0),
    writtenAfter: (written) => messages.length - 1 - written,
  };
}

const ROW = "SELECT rowid AS written, json FROM messages WHERE thread_id = ? AND id = ?";
const ROW_BEFORE = "SELECT id FROM messages WHERE thread_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT 1";
const PLACE = "SELECT at, rowid AS written FROM messages WHERE thread_id = ? AND id = ?";
const SINCE = "SELECT count(*) AS count FROM messages WHERE thread_id = ? AND at >= ?";
const WRITTEN_AFTER = "SELECT count(*) AS count FROM messages WHERE thread_id = ? AND rowid > ?";

/** The rows of a conversation that is not loaded, each read by its id as it is asked for. */
export function storedRows(threadId: string): BranchRows {
  return {
    leaf: readStoredActiveLeaf(threadId) || lastMessageId(threadId),
    row(id) {
      const stored = prepared(ROW).get(threadId, id) as { written: number; json: string } | undefined;
      if (!stored) return undefined;
      const message = JSON.parse(stored.json) as Message;
      // Stored without a parentId it follows the row before it, as in a loaded transcript.
      const parentId = message.parentId === undefined
        ? (prepared(ROW_BEFORE).get(threadId, stored.written) as { id: string } | undefined)?.id ?? null
        : message.parentId;
      return { message, written: stored.written, parentId };
    },
    find: (id) => prepared(PLACE).get(threadId, id) as { at: number; written: number } | undefined,
    since: (at) => (prepared(SINCE).get(threadId, at) as { count: number }).count,
    writtenAfter: (written) => (prepared(WRITTEN_AFTER).get(threadId, written) as { count: number }).count,
  };
}

/** The visible branch from its newest message back: of the transcript when it is loaded, else as it was read before or is
 * read now. */
export function branchEnd(threads: ThreadCache, threadId: string): BranchEnd {
  const loaded = threads.peek(threadId);
  return loaded ? new BranchEnd(loadedRows(loaded)) : threads.keptEnd(threadId, () => new BranchEnd(storedRows(threadId)));
}
