import { randomUUID } from "node:crypto";

import { SIDE_QUESTION_MAX_EXCHANGES, type SideTurn } from "../shared/side-question.ts";
import type { RequestAuth } from "./request-auth.ts";

/** Who may read, continue, fork or drop a side conversation: only the person who started it. */
export interface SideOwner {
  botId: string;
  threadId: string;
  actor: string;
}

export interface SideConversation extends SideOwner {
  id: string;
  anchorId: string;
  turns: SideTurn[];
  touchedAt: number;
}

export interface SideConversations {
  get(id: string, owner: SideOwner): SideConversation | null;
  /** Adds one question and its answer, starting the conversation when `id` is undefined. */
  add(id: string | undefined, owner: SideOwner, anchorId: string, question: string, answer: string): SideConversation | "full" | "gone";
  drop(id: string, owner: SideOwner): boolean;
  /** A deleted bot's side conversations go with it. */
  dropBot(botId: string): void;
}

export const sideConversationFull = (side: Pick<SideConversation, "turns">) => side.turns.length >= SIDE_QUESTION_MAX_EXCHANGES * 2;

export const SIDE_CONVERSATION_IDLE_MS = 60 * 60_000;
const MAX_CONVERSATIONS = 500;

export function sideActor(auth: RequestAuth, actorKey: (auth: RequestAuth & { kind: "session" }) => string): string {
  return auth.kind === "session" ? `session:${actorKey(auth)}` : "loopback";
}

/** Kept in memory only: a restart, an hour untouched or a dismissal ends one, and nothing of it reaches the chat. */
export function createSideConversations(now: () => number = Date.now): SideConversations {
  const live = new Map<string, SideConversation>();
  const sweep = () => {
    for (const [id, side] of live) if (now() - side.touchedAt > SIDE_CONVERSATION_IDLE_MS) live.delete(id);
  };
  const owned = (side: SideConversation | undefined, owner: SideOwner) =>
    side && side.botId === owner.botId && side.threadId === owner.threadId && side.actor === owner.actor ? side : null;

  return {
    get(id, owner) {
      sweep();
      return owned(live.get(id), owner);
    },
    add(id, owner, anchorId, question, answer) {
      sweep();
      const pair: SideTurn[] = [{ role: "user", text: question }, { role: "bot", text: answer }];
      if (id !== undefined) {
        const side = owned(live.get(id), owner);
        if (!side) return "gone";
        if (sideConversationFull(side)) return "full";
        side.turns.push(...pair);
        side.touchedAt = now();
        return side;
      }
      if (live.size >= MAX_CONVERSATIONS) {
        const oldest = [...live.values()].reduce((a, b) => (a.touchedAt <= b.touchedAt ? a : b));
        live.delete(oldest.id);
      }
      const side: SideConversation = { ...owner, id: randomUUID(), anchorId, turns: pair, touchedAt: now() };
      live.set(side.id, side);
      return side;
    },
    drop(id, owner) {
      return Boolean(owned(live.get(id), owner)) && live.delete(id);
    },
    dropBot(botId) {
      for (const [id, side] of live) if (side.botId === botId) live.delete(id);
    },
  };
}

export const sideConversations = createSideConversations();
