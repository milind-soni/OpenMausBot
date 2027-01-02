import type { ModelSelection } from "./wire.ts";

/** The bot that opened a thread on itself or a teammate. */
export interface TaskOpenedBy {
  botId: string;
  name: string;
  delegationId?: string;
  /** What kind of conversation the opener made this: "pair" is the one
   * durable conversation between two bots; "work" closes itself once its
   * result has been reported. */
  kind?: "pair" | "work";
  /** coordinate_bots opened it with thread "new" for one hand-off: it closes, and leaves the sidebar, once its result is
   * back (server/host/finished-work.ts). start_thread sets it only for a helper. */
  oneShot?: true;
  /** start_thread with helper (and report_back): a temporary helper of its own bot. Its thread stays folded under the
   * sidebar's Helpers while it works, unless it is open or needs the person, and closes, like a one-shot hand-off, once its result is back. */
  helper?: true;
  /** The model coordinate_bots chose for this thread alone. If the thread's model cannot run when the hand-off starts, it
   * fails instead of falling back to the bot's model. A repeat of the same choice is recognised even if the thread's model later changes. */
  pickedModel?: ModelSelection;
  /** Epoch ms this thread closes at, set when the person stopped the work handed to it: a new message there before then
   * takes it off and keeps the thread open. Older servers ignore it. */
  closesAt?: number;
  /** The burst this thread is one part of: it is listed under that burst's card. */
  burstId?: string;
  /** The opener's own conversation this "work" thread was opened from.
   * Everything that conversation later sends this bot continues here. */
  threadId?: string;
  /** start_thread: the opener's conversation this thread was opened from. Unlike `threadId` it grants nothing: the opener
   * may not steer or continue the thread through it (own-threads.ts `steersOwn` reads `threadId` only). */
  parentThreadId?: string;
  /** A parallel room job's thread: `threadId` is the room thread it came from, and the member must stay in that room. */
  roomLane?: true;
  /** Security invariant: harness-set only when the opening turn could use the owner's lent computer. */
  forOwner?: true;
  at: number;
}

/** The bot that closed a thread it opened (or one of its own). */
export interface TaskClosedBy {
  botId: string;
  name: string;
  at: number;
}

/** The completed message whose visible history seeded an independent conversation. */
export interface ForkOrigin {
  threadId: string;
  messageId: string;
}

export interface TaskCreation {
  /** The completed message whose visible history seeded this conversation. */
  origin?: ForkOrigin;
  /** Opaque receipt for a keyed conversation creation, scoped to the caller and owner. */
  creationKey?: string;
  /** A side chat (`/side`, `/btw`): the conversation it was opened beside. Its history is `origin`'s, when that had any. */
  sideOf?: string;
  /** start_thread with context "clean": a subagent of its bot that loads only its message, without the bot's persona,
   * memory, skills or any chat history. Set once at creation and kept, so every later turn stays clean. */
  contextMode?: "clean";
  /** Where the thread runs, when that is another machine of the bot's (bot link). Absent: here. */
  machine?: ThreadMachine;
}

/** A linked machine as a thread names it: its identity as recorded when linked, its name now, and whether it is online. */
export interface ThreadMachine {
  id: string;
  name: string;
  online?: boolean;
}
