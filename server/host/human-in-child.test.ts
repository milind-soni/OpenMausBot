import { describe, expect, it } from "vitest";
import { hasHumanInterventionInChild, isDirectPersonMessage, type ChildThreadMessage } from "./human-in-child.ts";

const msg = (overrides: Partial<ChildThreadMessage> = {}): ChildThreadMessage => ({
  role: "user",
  kind: "text",
  at: 1_000,
  ...overrides,
});

describe("human-in-child detection", () => {
  it("recognises a direct person message at or after handoff start", () => {
    expect(isDirectPersonMessage(msg())).toBe(true);
    expect(isDirectPersonMessage(msg({ via: "call" }))).toBe(true);
    expect(hasHumanInterventionInChild([msg({ at: 1_000 })], 1_000)).toBe(true);
    expect(hasHumanInterventionInChild([msg({ at: 1_500 })], 1_000)).toBe(true);
  });

  it("keeps the parent waiting for the result when a person answers a question or sign-in", () => {
    const answer = msg({ answersRequest: true });
    expect(hasHumanInterventionInChild([answer], 500)).toBe(false);
    expect(hasHumanInterventionInChild([answer, msg({ at: 1_001 })], 500)).toBe(true);
  });

  it("ignores messages from before the handoff started (standing thread history)", () => {
    expect(hasHumanInterventionInChild([msg({ at: 999 })], 1_000)).toBe(false);
  });

  it("ignores bot, activity, peerAsk, automated, aside, relayed, API, app, and reaction messages", () => {
    const ignored: ChildThreadMessage[] = [
      msg({ role: "bot" }),
      msg({ kind: "activity" }),
      msg({ peerAsk: { botId: "b2", name: "Scout" } }),
      msg({ automated: true }),
      msg({ aside: true }),
      msg({ relayed: true }),
      msg({ via: "api" }),
      msg({ fromApp: { messageId: "m1", title: "Notes" } }),
      msg({ reaction: "👍" }),
    ];
    for (const candidate of ignored) {
      expect(isDirectPersonMessage(candidate)).toBe(false);
    }
    expect(hasHumanInterventionInChild(ignored, 500)).toBe(false);
  });
});
