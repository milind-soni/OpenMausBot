import { describe, expect, it, vi } from "vitest";

import type { ProviderInstance } from "./contracts.ts";
import type { Decider } from "./decider/index.ts";
import { createDispatchClaims, DirectTurnSetupCancelled, type DirectTurnDispatchClaim } from "./host/dispatch-claims.ts";
import { noteTaskRouteTurnLimit, routeTurnHoldingSlot, taskRouteMayRetry } from "./task-routing-begin.ts";
import { resetTaskModelHolds, taskModelLimited } from "./task-routing-limits.ts";

const selection = { instanceId: "claude", model: "claude-haiku-4-5" };
const engine = {
  models: { default: selection.model, options: [] }, driverKind: "claudeAgent", enabled: true,
  adapter: { capabilities: {} },
} as unknown as ProviderInstance;
const claim: DirectTurnDispatchClaim = { id: "c1", botId: "bot", threadId: "t1", phase: "setup" };
const input = {
  enabled: true, pinned: false, imageRoute: false, fallback: selection,
  route: { tier: null, model: selection.model }, tiers: { free: selection }, engines: () => engine,
  text: "thanks!", images: 0, path: [], messageId: "",
};

describe("routeTurnHoldingSlot", () => {
  it("releases the slot and returns the choice when nobody stopped the turn", async () => {
    const claims = createDispatchClaims<DirectTurnDispatchClaim>();
    const routed = await routeTurnHoldingSlot(claims, claim, { ...input, config: {}, decider: { choose: vi.fn() } });
    expect(routed.selection?.model).toBe(selection.model);
    expect(claims.has("t1")).toBe(false);
  });

  it("wakes waiting sends after a refusal releases the setup slot", async () => {
    const claims = createDispatchClaims<DirectTurnDispatchClaim>();
    const drain = vi.fn(() => expect(claims.has("t1")).toBe(false));
    await expect(routeTurnHoldingSlot(claims, claim, {
      ...input, config: {}, decider: { choose: vi.fn() }, limited: () => true,
    }, drain)).rejects.toMatchObject({ status: 409 });
    expect(drain).toHaveBeenCalledOnce();
  });

  it("aborts the classifier and the turn when Stop removes the claim", async () => {
    const claims = createDispatchClaims<DirectTurnDispatchClaim>();
    let aborted = false;
    const choose = vi.fn((...args: unknown[]) => new Promise((resolve) => {
      const { signal } = args[3] as { signal: AbortSignal };
      signal.addEventListener("abort", () => { aborted = true; resolve({ ok: false }); });
    }));
    const config = { decider: { enabled: true, key: "tsk_test", jobs: { turnModel: true } } };
    const drain = vi.fn();
    const pending = routeTurnHoldingSlot(claims, claim, { ...input, config, decider: { choose } as unknown as Pick<Decider, "choose"> }, drain);
    claims.delete("t1");
    await expect(pending).rejects.toBeInstanceOf(DirectTurnSetupCancelled);
    expect(aborted).toBe(true);
    expect(drain).toHaveBeenCalledTimes(1);
  });
});

describe("noteTaskRouteTurnLimit", () => {
  it("holds the model for a limit reported after the turn started", () => {
    resetTaskModelHolds();
    expect(noteTaskRouteTurnLimit({}, "HTTP 429 Too Many Requests", selection)).toBe(true);
    expect(taskModelLimited(selection)).toBe(true);
  });

  it("leaves the model open after any other failure", () => {
    resetTaskModelHolds();
    expect(noteTaskRouteTurnLimit({}, "the run ended without a result", selection)).toBe(false);
    expect(taskModelLimited(selection)).toBe(false);
  });
});

describe("taskRouteMayRetry", () => {
  const clear = {
    routed: true, mayRecover: true, cardContinuation: false, stopped: false,
    steeredWaiting: false, settingsUnchanged: true, latestMessage: true,
  };

  it("retries when nothing has moved on", () => {
    expect(taskRouteMayRetry(clear)).toBe(true);
  });

  it.each(Object.keys(clear) as (keyof typeof clear)[])("does not retry when %s changes", (key) => {
    expect(taskRouteMayRetry({ ...clear, [key]: !clear[key] })).toBe(false);
  });
});
