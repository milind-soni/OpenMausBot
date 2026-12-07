import { describe, expect, it } from "vitest";

import { settleRequestCard } from "./host/ask-cards.ts";
import { closeApprovalsCutByShutdown, closeLeftOpenApprovals, openApproval, restartCutAsks, restartedCard, resumedLineTool, WAITING_AT_RESTART } from "./restart-asks.ts";
import type { OptionCardData, WireMessage as Message } from "../shared/wire.ts";

const START = 1_800_000_000_000;
const approval: OptionCardData = { requestId: "req-1", requestType: "permission", title: "Run rm -rf build?", subtitle: "Bash", options: ["Allow once", "Deny"] };
const question: OptionCardData = { requestId: "req-2", requestType: "question", title: "Which folder?", subtitle: "", options: ["build", "dist"] };
const proposal: OptionCardData = { requestId: "req-3", title: "Add a routine?", subtitle: "Every morning at 9", options: ["Confirm", "Cancel"], tool: "routine" };
const line = (id: string, at: number, card?: OptionCardData): Message => ({ id, role: card ? "bot" : "user", kind: card ? "card" : "text", at, ...(card ? { card } : { text: "Clean the build" }) }) as Message;

function cutWith(lines: Message[], first: string | null = null, write?: () => void) {
  const closed: Array<[string, OptionCardData]> = [];
  const logged: string[] = [];
  const { cut, close } = restartCutAsks({ first: () => first, lines: () => lines, log: (text) => logged.push(text),
    closeCard: (_threadId, id, card) => { write?.(); closed.push([id, restartedCard(card)]); } });
  return { cut, close, closed, logged };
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

describe("an approval a restart left open on another path", () => {
  const ask = () => line("ask", START - 2_000);
  const open = () => line("card", START - 1_000, approval);

  it("is closed when a memory freeze ends the turn, which keeps the freeze's line", () => {
    const { cut, closed } = cutWith([ask(), open()], "froze");
    expect(cut("t", START - 2_000)).toBe("froze");
    expect(closed.map(([id]) => id)).toEqual(["card"]);
  });

  it("is closed for a turn that ends or waits for another reason, and says whether the turn waited on it", () => {
    const { close, closed } = cutWith([ask(), open()]);
    expect(close("t", START - 2_000)).toBe(true);
    expect(closed.map(([id]) => id)).toEqual(["card"]);
    expect(cutWith([ask()]).close("t", START - 2_000)).toBe(false);
    expect(cutWith([ask(), open()]).close("t", undefined)).toBe(false);
  });

  it("still keeps the turn from running again when its card cannot be written", () => {
    const { cut, logged } = cutWith([ask(), open()], null, () => { throw new Error("disk full"); });
    expect(cut("t", START - 2_000)).toBe(WAITING_AT_RESTART);
    expect(logged).toEqual(["restart: approval card in t could not be closed: disk full"]);
  });

  it("reads Not answered at startup when it was a held Send on your behalf? card, and a settled card is left alone", () => {
    const outbound: OptionCardData = { requestId: "req-5", title: "Send on your behalf?", subtitle: "", options: ["Allow", "Deny"], tool: "gmail_send", outboundRequest: { tool: "gmail_send", app: "Gmail", calls: [] } };
    const lines = [line("held", START, outbound), line("sent", START, { ...outbound, requestId: "req-6", answered: "allow" })];
    const patched: Array<[string, OptionCardData]> = [];
    const store = { messagesFor: () => lines, patchMessage: (_threadId: string, id: string, patch: { card: OptionCardData }) => { patched.push([id, patch.card]); return true; } };
    expect(closeLeftOpenApprovals(store, [{ threadId: "t", messageId: "held" }, { threadId: "t", messageId: "sent" }])).toBe(1);
    expect(patched).toEqual([["held", restartedCard(outbound)]]);
  });

  it("at shutdown, one card that cannot be written does not stop the others closing", () => {
    const closed: string[] = [];
    const cards: Record<string, OptionCardData> = { a: approval, b: { ...approval, requestId: "req-7" } };
    closeApprovalsCutByShutdown([["t:req-1", "a"], ["t:req-7", "b"]], (_threadId, id) => cards[id],
      (_threadId, id) => { if (id === "a") throw new Error("disk full"); closed.push(id); });
    expect(closed).toEqual(["b"]);
  });
});

it("writes Resuming after a restart as a chat notice, which every chat shows", () => {
  expect(resumedLineTool()).toEqual({ name: "notice: Resuming after a restart", nameCode: "chat.notice.resumingAfterRestart", ok: true });
});
