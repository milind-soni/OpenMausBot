import { describe, expect, it } from "vitest";

import type { PersonWait } from "../../shared/person-wait.ts";
import { createPhoneAsk, type PhoneAskDeps } from "./phone-ask.ts";

const THREADS: Record<string, string> = { "scout-chat": "scout", "scout-side": "scout", "posthog-chat": "posthog" };

interface Card { id: string; at: number; threadId: string; from?: string; card?: Record<string, unknown>; hiddenBranch?: boolean; live?: boolean }

function world(cards: Card[], waiting: Array<PersonWait & { threadId: string; botId: string }> = [], held: string[] = []) {
  const bots = new Map([["scout", { id: "scout" }], ["posthog", { id: "posthog" }]]);
  const store = {
    bot: (id: string) => bots.get(id) ?? null,
    botByThread: (threadId: string) => bots.get(THREADS[threadId] ?? "") ?? null,
    activePath: (threadId: string) => cards.filter((card) => card.threadId === threadId && !card.hiddenBranch).map(({ id }) => ({ id })),
    tasks: (botId: string) => Object.entries(THREADS).filter(([, owner]) => owner === botId).map(([threadId]) => ({ threadId, activity: held.includes(threadId) ? "waiting-on-you" : "idle" })),
  };
  return createPhoneAsk({
    store: store as unknown as PhoneAskDeps["store"],
    openCards: () => cards.map(({ id, at, threadId, from, card }) => ({ id, at, threadId, fromBotId: from ?? null, card: card ? JSON.stringify({ title: "Which file?", subtitle: "", options: ["Allow", "Deny"], requestId: `req-${id}`, ...card }) : "{" })),
    live: (threadId, requestId) => cards.some((card) => card.threadId === threadId && `req-${card.id}` === requestId && card.live !== false),
    waiting: () => waiting,
  });
}

const resting = (kind: PersonWait["kind"], messageId: string, at: number, threadId = "scout-chat", botId = "scout") => ({ kind, messageId, at, threadId, botId, label: "x" });

describe("what a bot waits on, for its activity on a closed phone", () => {
  it("is the approval a running turn waits on, with the choices a button can give", () => {
    const ask = world([{ id: "m1", at: 5, threadId: "scout-chat", card: { tool: "Bash" } }]);
    expect(ask("scout")).toEqual({
      id: "m1", kind: "approval", threadId: "scout-chat", at: 5,
      choices: { request: { threadId: "scout-chat", requestId: "req-m1", permission: true }, answers: [{ label: "Allow", refusal: false }, { label: "Deny", refusal: true }] },
    });
    expect(ask("posthog")).toBeUndefined();
  });

  it("is the newest of its waits, whether or not a button can answer it", () => {
    const cards = [
      { id: "m1", at: 5, threadId: "scout-chat", card: { tool: "Bash" } },
      { id: "m2", at: 9, threadId: "scout-side", card: { options: ["x".repeat(61)] } },
    ];
    expect(world(cards)("scout")).toEqual({ id: "m2", kind: "question", threadId: "scout-side", at: 9 });
    expect(world(cards, [resting("sign-in", "m3", 12)])("scout")).toEqual({ id: "m3", kind: "signIn", threadId: "scout-chat", at: 12 });
  });

  it("leaves out a card on a branch the person left, one no turn waits on, and one that cannot be read", () => {
    expect(world([
      { id: "m1", at: 5, threadId: "scout-chat", card: { tool: "Bash" }, hiddenBranch: true },
      { id: "m2", at: 6, threadId: "scout-chat", card: { tool: "Bash" }, live: false },
      { id: "m3", at: 7, threadId: "scout-chat" },
    ])("scout")).toBeUndefined();
  });

  it("keeps a question's choices after its turn has ended", () => {
    expect(world([{ id: "m1", at: 5, threadId: "scout-chat", card: { options: ["Tea", "Coffee"] }, live: false }], [resting("question", "m1", 5)])("scout"))
      .toMatchObject({ id: "m1", kind: "question", choices: { answers: [{ label: "Tea" }, { label: "Coffee" }] } });
  });

  it("offers no buttons for a skill request", () => {
    expect(world([{ id: "m1", at: 5, threadId: "scout-chat", card: { skillRequest: { name: "x" } } }], [resting("review", "m1", 5)])("scout"))
      .toEqual({ id: "m1", kind: "approval", threadId: "scout-chat", at: 5 });
  });

  it("is the asking bot's in a room, and the conversation's own bot's once that bot is gone", () => {
    const ask = world([{ id: "m1", at: 5, threadId: "room", from: "posthog", card: { tool: "Bash" } }, { id: "m2", at: 6, threadId: "scout-chat", from: "removed", card: { tool: "Bash" } }]);
    expect(ask("posthog")).toMatchObject({ id: "m1", threadId: "room" });
    expect(ask("scout")).toMatchObject({ id: "m2" });
  });

  it.each([["password", "other"], ["sign-in", "signIn"], ["connect", "signIn"], ["review", "approval"], ["question", "question"]] as const)("names a %s the way the phone does", (kind, named) => {
    expect(world([], [resting(kind, "m1", 5)])("scout")).toEqual({ id: "m1", kind: named, threadId: "scout-chat", at: 5 });
  });

  it("still waits where a conversation is held for the person with no card, as for its AI's sign-in", () => {
    expect(world([], [], ["scout-side"])("scout")).toEqual({ id: "scout-side", kind: "other", threadId: "scout-side" });
  });
});
