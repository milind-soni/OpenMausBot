import { describe, expect, it } from "vitest";
import { feedbackDelivered, feedbackTarget } from "./chat-feedback";
import type { Message } from "@/state/store";

const answer: Message = { id: "answer", role: "bot", kind: "text", text: "A completed answer", at: 1 };
const sent: Message = { id: "reply", sendId: "local", role: "user", kind: "text", text: "Use bullets instead.", at: 2 };
const offer = { threadId: "here", botId: "bot", sendId: "local", answerId: answer.id, team: false, text: sent.text!, draft: sent.text! };

describe("feedback delivery", () => {
  it("requires a real bot result, and respects an explicit reply", () => {
    expect(feedbackTarget([])).toBeUndefined();
    expect(feedbackTarget([answer, { ...answer, kind: "digest" }])).toBe(answer);
    expect(feedbackTarget([answer, sent])).toBeUndefined();
    expect(feedbackTarget([answer, sent], answer.id)).toBe(answer);
    expect(feedbackTarget([answer], "someone-else")).toBeUndefined();
    expect(feedbackTarget([answer, { ...answer, kind: "options" }])).toBeUndefined();
    expect(feedbackTarget([{ ...answer, kind: "activity" }])).toBeUndefined();
    expect(feedbackTarget([answer, { ...answer, automated: true }])).toBeUndefined();
  });

  it("binds to one delivered, unchanged local send, even after the bot answers", () => {
    expect(feedbackDelivered(offer, [answer, sent, { ...answer, id: "next" }])).toBe(true);
    for (const row of [{ id: "optimistic-local" }, { sendId: "peer" }, { text: "edited" }]) {
      expect(feedbackDelivered(offer, [answer, { ...sent, ...row }])).toBe(false);
    }
    expect(feedbackDelivered(offer, [sent])).toBe(false);
    expect(feedbackDelivered(offer, [answer, sent, { ...sent, sendId: "later" }])).toBe(false);
  });
});
