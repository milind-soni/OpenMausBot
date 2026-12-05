import { describe, expect, it } from "vitest";

import { settleRequestCard } from "./host/ask-cards.ts";
import { openApproval, restartCutAsks, restartedCard, resumedLineTool, WAITING_AT_RESTART } from "./restart-asks.ts";
import type { OptionCardData, WireMessage as Message } from "../shared/wire.ts";

const START = 1_800_000_000_000;
const approval: OptionCardData = { requestId: "req-1", requestType: "permission", title: "Run rm -rf build?", subtitle: "Bash", options: ["Allow once", "Deny"] };
const question: OptionCardData = { requestId: "req-2", requestType: "question", title: "Which folder?", subtitle: "", options: ["build", "dist"] };
const proposal: OptionCardData = { requestId: "req-3", title: "Add a routine?", subtitle: "Every morning at 9", options: ["Confirm", "Cancel"], tool: "routine" };
const line = (id: string, at: number, card?: OptionCardData): Message => ({ id, role: card ? "bot" : "user", kind: card ? "card" : "text", at, ...(card ? { card } : { text: "Clean the build" }) }) as Message;

function cutWith(lines: Message[], first: string | null = null) {
  const closed: Array<[string, OptionCardData]> = [];
  const cut = restartCutAsks({ first: () => first, lines: () => lines, closeCard: (_threadId, id, card) => { closed.push([id, restartedCard(card)]); } });
  return { cut, closed };
}

describe("an approval open when OpenMausBot restarted", () => {
  it("closes the card as unanswered, never denied, and the turn waits for Retry in place of running again", () => {
    const { cut, closed } = cutWith([line("ask", START - 2_000), line("card", START - 1_000, approval)]);
    expect(cut("t", START - 2_000)).toBe(WAITING_AT_RESTART);
    expect(closed).toEqual([["card", { ...approval, options: [], restarted: true, dismissed: true, expired: true }]]);
    expect(closed[0]![1].answered).toBeUndefined();
  });

  it("keeps a card a clean stop already closed, so the engine's shutdown cannot turn it into Denied", () => {
    const card = restartedCard(approval);
    const { cut, closed } = cutWith([line("ask", START - 2_000), line("card", START - 1_000, card)]);
    expect(cut("t", START - 2_000)).toBe(WAITING_AT_RESTART);
    expect(closed).toEqual([]);
    const patches: unknown[] = [];
    settleRequestCard({ messagesFor: () => [line("card", START - 1_000, card)], patchMessage: (...args: unknown[]) => { patches.push(args); } } as never,
      { threadId: "t", requestId: "req-1", behavior: "deny", source: "system" } as never, "card");
    expect(patches).toEqual([]);
  });

  it("runs the turn again as before when nothing waits on an approval, and leaves question cards and older cards alone", () => {
    expect(cutWith([line("ask", START - 2_000)]).cut("t", START - 2_000)).toBeNull();
    expect(cutWith([line("ask", START - 2_000), line("card", START - 1_000, question)]).cut("t", START - 2_000)).toBeNull();
    expect(cutWith([line("card", START - 9_000, approval), line("ask", START - 2_000)]).cut("t", START - 2_000)).toBeNull();
    expect(cutWith([line("ask", START - 2_000), line("card", START - 1_000, { ...approval, answered: "allow" })]).cut("t", START - 2_000)).toBeNull();
    expect(cutWith([line("ask", START - 2_000), line("card", START - 1_000, approval)], "froze").cut("t", START - 2_000)).toBe("froze");
    expect(openApproval(question)).toBe(false);
  });

  it("leaves a routine, profile or model proposal open, since it can still be confirmed after a restart", () => {
    const { cut, closed } = cutWith([line("ask", START - 2_000), line("card", START - 1_000, proposal)]);
    expect(cut("t", START - 2_000)).toBeNull();
    expect(closed).toEqual([]);
    expect(openApproval(proposal)).toBe(false);
    expect(openApproval({ requestId: "req-4", title: "Send on your behalf?", subtitle: "", options: ["Allow", "Deny"], outboundRequest: { tool: "gmail_send", app: "Gmail" } })).toBe(true);
  });
});

it("writes Resuming after a restart as a chat notice, which every chat shows", () => {
  expect(resumedLineTool()).toEqual({ name: "notice: Resuming after a restart", nameCode: "chat.notice.resumingAfterRestart", ok: true });
});
