import { describe, expect, it } from "vitest";

import { TurnUsageLimitRefusedError } from "./contracts.ts";
import { chooseTaskTier, heuristicWork, isLimitFailure, type ChooseTierInput, type TierSlot } from "./task-routing.ts";
import { holdTaskModel, limitHoldUntil, resetTaskModelHolds, taskModelLimited } from "./task-routing-limits.ts";

const slot = (name: TierSlot["name"], model: string, extra: Partial<TierSlot> = {}): TierSlot => ({
  name, selection: { instanceId: "claude", model }, limited: false,
  facts: { id: model, label: model, vision: true, tools: true, contextWindow: 200_000 },
  ...extra,
});

const tiers = {
  free: slot("free", "haiku"),
  daily: slot("daily", "sonnet"),
  advanced: slot("advanced", "opus", { facts: { id: "opus", label: "opus", vision: true, tools: true, contextWindow: 1_000_000 } }),
};

const base: ChooseTierInput = {
  tiers, needsVision: false, needsTools: true, needsAdvanced: false, failed: false,
};

describe("chooseTaskTier", () => {
  it.each([
    { name: "free is the default", input: base, want: { name: "free", model: "haiku", reason: "free" } },
    { name: "a limited free tier moves to daily", input: { ...base, tiers: { ...tiers, free: slot("free", "haiku", { limited: true }) } }, want: { name: "daily", model: "sonnet", reason: "free-limit" } },
    { name: "after the free limit resets, free is used again", input: base, want: { name: "free", model: "haiku", reason: "free" } },
    { name: "an empty free tier is skipped", input: { ...base, tiers: { daily: tiers.daily, advanced: tiers.advanced } }, want: { name: "daily", model: "sonnet", reason: "free-limit" } },
    { name: "empty free and daily skip to advanced", input: { ...base, tiers: { advanced: tiers.advanced } }, want: { name: "advanced", model: "opus", reason: "capability" } },
    { name: "a hard task uses advanced", input: { ...base, needsAdvanced: true }, want: { name: "advanced", model: "opus", reason: "task-advanced" } },
    { name: "a failed turn uses advanced", input: { ...base, failed: true }, want: { name: "advanced", model: "opus", reason: "failure" } },
    { name: "images skip a free model that cannot see", input: { ...base, needsVision: true, tiers: { ...tiers, free: slot("free", "blind", { facts: { id: "blind", label: "blind", vision: false, tools: true } }) } }, want: { name: "daily", model: "sonnet", reason: "capability" } },
    { name: "a long thread skips a short window", input: { ...base, contextTokens: 150_000 }, want: { name: "advanced", model: "opus", reason: "capability" } },
    { name: "a pinned model wins over every tier", input: { ...base, pinned: { instanceId: "claude", model: "sonnet" }, needsAdvanced: true }, want: { name: "pin", model: "sonnet", reason: "pin" } },
    { name: "a limited daily tier yields to advanced on a hard task", input: { ...base, needsAdvanced: true, tiers: { ...tiers, daily: slot("daily", "sonnet", { limited: true }) } }, want: { name: "advanced", model: "opus", reason: "task-advanced" } },
    { name: "free and daily limits land on advanced as daily-limit", input: { ...base, tiers: { ...tiers, free: slot("free", "haiku", { limited: true }), daily: slot("daily", "sonnet", { limited: true }) } }, want: { name: "advanced", model: "opus", reason: "daily-limit" } },
    { name: "a free limit with no daily tier lands on advanced as free-limit", input: { ...base, tiers: { free: slot("free", "haiku", { limited: true }), advanced: tiers.advanced } }, want: { name: "advanced", model: "opus", reason: "free-limit" } },
  ])("$name", ({ input, want }) => {
    expect(chooseTaskTier(input)).toMatchObject({ name: want.name, selection: { model: want.model }, reason: want.reason });
  });

  it("returns nothing when every tier is empty", () => {
    expect(chooseTaskTier({ ...base, tiers: {} })).toBeUndefined();
  });
});

describe("limit holds", () => {
  it("holds a model until its reset, then lets free run again", () => {
    resetTaskModelHolds();
    const free = { instanceId: "openrouter", model: "free" };
    holdTaskModel(free, 1_000);
    expect(taskModelLimited(free, 999)).toBe(true);
    expect(taskModelLimited(free, 1_000)).toBe(false);
  });

  it("does not treat one instance's hold as another's", () => {
    resetTaskModelHolds();
    holdTaskModel({ instanceId: "openrouter", model: "free" }, Date.now() + 60_000);
    expect(taskModelLimited({ instanceId: "other", model: "free" })).toBe(false);
  });

  it("does not shorten a known reset after a concurrent refusal without a deadline", () => {
    resetTaskModelHolds();
    const now = Date.now(), model = { instanceId: "test", model: "one" };
    holdTaskModel(model, now + 86_400_000);
    holdTaskModel(model, limitHoldUntil(undefined, now));
    expect(taskModelLimited(model, now + 360_000)).toBe(true);
    expect(taskModelLimited(model, now + 86_400_000)).toBe(false);
  });

  it("drops expired holds on write and keeps the table bounded", () => {
    resetTaskModelHolds();
    holdTaskModel({ instanceId: "openrouter", model: "stale" }, 1);
    expect(taskModelLimited({ instanceId: "openrouter", model: "stale" }, 2)).toBe(false);
    for (let at = 0; at < 1024; at++) holdTaskModel({ instanceId: "openrouter", model: `m${at}` }, Date.now() + 60_000);
    holdTaskModel({ instanceId: "openrouter", model: "newest" }, Date.now() + 60_000);
    expect(taskModelLimited({ instanceId: "openrouter", model: "m0" })).toBe(false);
    expect(taskModelLimited({ instanceId: "openrouter", model: "newest" })).toBe(true);
  });

  it("uses a named reset, otherwise a five-minute hold", () => {
    expect(limitHoldUntil(5_000, 1_000)).toBe(5_000);
    expect(limitHoldUntil(undefined, 1_000)).toBe(1_000 + 5 * 60_000);
  });
});

describe("heuristicWork", () => {
  const plain = { attachments: 0, priorTurnUsedTools: false };
  it("keeps a short chat line light and sends debugging deep", () => {
    expect(heuristicWork({ ...plain, text: "thanks!" })).toBe("light");
    expect(heuristicWork({ ...plain, text: "debug the failing migration" })).toBe("deep");
  });
});

describe("isLimitFailure", () => {
  it("recognises a 429, a quota refusal and a usage limit", () => {
    expect(isLimitFailure(new Error("429 rate limit"))).toBe(true);
    expect(isLimitFailure(new Error("quota exhausted"))).toBe(true);
    expect(isLimitFailure(new TurnUsageLimitRefusedError("t", "OpenRouter is at its usage limit."))).toBe(true);
    expect(isLimitFailure(Object.assign(new Error("nope"), { status: 429 }))).toBe(true);
    expect(isLimitFailure(new Error("model refused the prompt"))).toBe(false);
  });

  it("does not treat ordinary text that mentions 429 or a rate limit as a provider refusal", () => {
    expect(isLimitFailure(new Error("why did the API return 429 quota error"))).toBe(false);
    expect(isLimitFailure(new Error("the file mentions a rate limit"))).toBe(false);
  });
});
