import { describe, expect, it } from "vitest";
import { SELF_THREAD_REFUSAL, selfThreadRefusal } from "./self-threads.ts";

describe("selfThreadRefusal", () => {
  it("lets a person's own request, or a routine's, open threads on the bot", () => {
    expect(selfThreadRefusal({ handoff: false, requestLine: {} })).toBeUndefined();
    expect(selfThreadRefusal({ handoff: false, requestLine: undefined })).toBeUndefined();
  });

  it("refuses a teammate's hand-off, and a thread the bot opened on itself", () => {
    expect(selfThreadRefusal({ handoff: true, requestLine: {} })).toBe(SELF_THREAD_REFUSAL);
    expect(selfThreadRefusal({ handoff: false, requestLine: { peerAsk: { botId: "post" } } })).toBe(SELF_THREAD_REFUSAL);
  });

  it("tells a person who steered a hand-off when to ask again without opening a thread mid-turn", () => {
    const refusal = selfThreadRefusal({ handoff: true, requestLine: { steered: true } });
    expect(refusal).toContain("ask again once this turn ends");
    expect(refusal).toContain("Do not retry");
    expect(selfThreadRefusal({ handoff: false, requestLine: { steered: true } })).toBeUndefined();
  });

  it("keeps the original refusal for a steered teammate request or automation during a hand-off", () => {
    const requestLine = { steered: true, peerAsk: { botId: "post" } };
    expect(selfThreadRefusal({ handoff: true, requestLine })).toBe(SELF_THREAD_REFUSAL);
    expect(selfThreadRefusal({ handoff: false, requestLine })).toBe(SELF_THREAD_REFUSAL);
    expect(selfThreadRefusal({ handoff: true, requestLine: { steered: true, automated: true } })).toBe(SELF_THREAD_REFUSAL);
  });
});
