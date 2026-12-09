// Conversations made ahead of a person's first message in a blank chat, so the bot's engine can start while they type.
// One stays out of every list until it has a message or the blank chat that made it lands in it, and goes when it was
// left unused: when the blank chat closes, once it waits past PREPARED_TTL_MS, and at the next start of the server.
import { readFileSync } from "node:fs";

import { writeFileAtomic } from "./atomic.ts";

/** A conversation made ahead and never used is removed this long after it was made. */
export const PREPARED_TTL_MS = 15 * 60_000;
/** At most this many wait at once; a new one past it retires the oldest. */
const MOST = 8;

export interface PreparedThreadsDeps {
  /** Where the conversations still waiting are kept, so a restart can remove them. */
  file?: string;
  /** The conversation has no message yet. */
  blank(threadId: string): boolean;
  /** A turn is being set up or running there. */
  busy(botId: string, threadId: string): boolean;
  /** Removes the bot's conversations that were never used. */
  remove(botId: string, threadIds: string[]): void;
  now?: () => number;
}

export function createPreparedThreads(deps: PreparedThreadsDeps) {
  const now = deps.now ?? Date.now;
  const waiting = new Map<string, { botId: string; at: number }>();
  const save = () => {
    if (!deps.file) return;
    try { writeFileAtomic(deps.file, JSON.stringify([...waiting].map(([threadId, held]) => ({ threadId, ...held }))), { mode: 0o600, durable: false }); } catch {}
  };
  const going = new Set<string>();
  const retire = (threadIds: string[]) => {
    const byBot = new Map<string, string[]>();
    for (const threadId of threadIds) {
      const held = waiting.get(threadId);
      waiting.delete(threadId);
      if (!held || !deps.blank(threadId) || deps.busy(held.botId, threadId)) continue;
      byBot.set(held.botId, [...(byBot.get(held.botId) ?? []), threadId]);
    }
    for (const [botId, ids] of byBot) {
      for (const id of ids) going.add(id);
      try { deps.remove(botId, ids); } catch {} finally { for (const id of ids) going.delete(id); }
    }
    if (threadIds.length) save();
  };

  return {
    /** A blank chat made `threadId` ahead of its first message. */
    add(botId: string, threadId: string): void {
      waiting.set(threadId, { botId, at: now() });
      if (waiting.size > MOST) retire([waiting.keys().next().value!]);
      save();
    },
    /** Kept out of the conversation lists: made ahead, with no message yet. */
    hidden(threadId: string): boolean {
      return waiting.has(threadId) && deps.blank(threadId);
    },
    /** No list ever showed it: still hidden, or being removed as one that never was used. */
    unlisted(threadId: string): boolean {
      return going.has(threadId) || (waiting.has(threadId) && deps.blank(threadId));
    },
    /** The blank chat that made it sent its first message into it: an ordinary conversation from now on. */
    land(threadId: string): boolean {
      if (!waiting.delete(threadId)) return false;
      save();
      return true;
    },
    /** The blank chat closed without sending: the conversation goes, unless a message reached it meanwhile. */
    discard(botId: string, threadId: string): boolean {
      if (waiting.get(threadId)?.botId !== botId) return false;
      retire([threadId]);
      return true;
    },
    /** Removes those that waited past PREPARED_TTL_MS, and lets go of those that got a message. */
    sweep(): void {
      const due = [...waiting].filter(([threadId, held]) => !deps.blank(threadId) || now() - held.at > PREPARED_TTL_MS).map(([threadId]) => threadId);
      retire(due);
    },
    /** At start: every conversation a previous run left waiting goes. */
    restore(): void {
      if (!deps.file) return;
      let saved: unknown;
      try { saved = JSON.parse(readFileSync(deps.file, "utf8")); } catch { return; }
      for (const entry of Array.isArray(saved) ? saved : []) {
        const { threadId, botId } = (entry ?? {}) as { threadId?: unknown; botId?: unknown };
        if (typeof threadId === "string" && typeof botId === "string") waiting.set(threadId, { botId, at: 0 });
      }
      retire([...waiting.keys()]);
    },
    has: (threadId: string): boolean => waiting.has(threadId),
  };
}
export type PreparedThreads = ReturnType<typeof createPreparedThreads>;
