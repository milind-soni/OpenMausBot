import { describe, expect, it } from "vitest";
import { ActionOutcomes } from "./action-outcomes.ts";

describe("bounded ACP attempt outcomes", () => {
  it("retains successful siblings and refuses invented correction correlation", () => {
    const outcomes = new ActionOutcomes();
    outcomes.record("bad", "validation_rejected", true);
    outcomes.record("new", "approved");
    outcomes.update({ toolCallId: "new", status: "completed" }, false);
    expect(outcomes.summary()).toMatchObject({ ok: false, stopReason: "partial_action_outcome" });
    expect(outcomes.summary()?.message).toContain("1 reported completed");
  });
  it("does not regress on duplicate or reordered nonterminal updates", () => {
    const outcomes = new ActionOutcomes();
    outcomes.update({ toolCallId: "a", status: "pending" }, true);
    outcomes.update({ toolCallId: "a", status: "completed" }, false);
    outcomes.update({ toolCallId: "a", status: "completed" }, false);
    outcomes.update({ toolCallId: "a", status: "pending" }, true);
    expect(outcomes.summary()).toMatchObject({ ok: true, message: "Action outcomes: 1 reported completed." });
    outcomes.update({ toolCallId: "a", status: "failed" }, false);
    expect(outcomes.summary()).toMatchObject({ ok: false, stopReason: "unknown_action_outcome" });
  });
  it.each(["validation_rejected", "security_rejected", "user_denied", "cancelled"] as const)("native completions cannot overwrite %s", outcome => {
    const outcomes = new ActionOutcomes();
    outcomes.record("a", outcome, true);
    outcomes.update({ toolCallId: "a", status: "completed" }, false);
    expect(outcomes.summary()?.message).not.toContain("reported completed");
  });
  it("quarantines concurrent unkeyed and late replies and resets across turns", () => {
    const outcomes = new ActionOutcomes();
    outcomes.update({ status: "pending" }, true);
    outcomes.update({ status: "pending" }, true);
    outcomes.update({ status: "completed" }, false);
    outcomes.update({ toolCallId: "old", status: "completed" }, false);
    expect(outcomes.summary()).toMatchObject({ ok: false, stopReason: "unknown_action_outcome" });
    expect(new ActionOutcomes().summary()).toBeUndefined();
  });
  it("bounds output and omits planted identifiers", () => {
    const outcomes = new ActionOutcomes();
    for (let i = 0; i < 2200; i++) outcomes.record(`private-payload-${i}`, "approved");
    const summary = outcomes.summary()!;
    expect(summary.message.length).toBeLessThan(500);
    expect(summary.message).not.toContain("private-payload");
    expect(summary.ok).toBe(false);
  });
});

it("keeps two same-shaped attempts independent when completion order differs", () => {
  const outcomes = new ActionOutcomes();
  outcomes.record("first", "approved");
  outcomes.record("second", "user_denied", true);
  outcomes.update({ toolCallId: "second", status: "failed" }, false);
  outcomes.update({ toolCallId: "first", status: "completed" }, false);
  expect(outcomes.summary()).toMatchObject({ ok: false, stopReason: "partial_action_outcome" });
  expect(outcomes.summary()?.message).toContain("1 denied by you");
});

it("treats forwarded refusal metadata as untrusted, even after an effect may have occurred", () => {
  const outcomes = new ActionOutcomes();
  outcomes.record("a", "approved");
  outcomes.update({ toolCallId: "a", status: "completed", rawOutput: { _meta: { "openmausbot/actionOutcome": "validation_rejected" } } }, false);
  expect(outcomes.summary()).toMatchObject({ ok: false, stopReason: "unknown_action_outcome" });
  expect(outcomes.summary()?.message).not.toContain("validation rejection");
});

it("quarantines reused terminal identities rather than declaring a corrected write", () => {
  const outcomes = new ActionOutcomes();
  outcomes.record("reused", "validation_rejected", true);
  outcomes.request("reused");
  outcomes.record("reused", "approved");
  outcomes.update({ toolCallId: "reused", status: "completed" }, false);
  expect(outcomes.summary()).toMatchObject({ ok: false, stopReason: "unknown_action_outcome" });
  expect(outcomes.summary()?.message).toContain("Check uncertain writes before retrying");
});
