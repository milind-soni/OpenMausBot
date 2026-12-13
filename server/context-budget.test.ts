import { expect, it } from "vitest";
import { compactBudget, compactionReading, contextMeasuredForSelection, contextWindowFor, shouldCompact, DEFAULT_CONTEXT_WINDOW } from "./context-budget.ts";
import { modelContextWindow } from "./model-context-window.ts";

it("tags a quick turn with the selection it came from and that model's window", () => {
  const selection = { instanceId: "codex", model: "gpt-5.5" };
  const quick = contextMeasuredForSelection(selection, { tokens: 40_000, window: 128_000 }, selection);
  expect(quick).toEqual({ tokens: 40_000, window: modelContextWindow("gpt-5.5"), model: "codex:gpt-5.5" });
  expect(contextMeasuredForSelection(
    { instanceId: "local", model: "custom-x" },
    { tokens: 12, window: 8_000 },
    { model: "custom-x" },
  )).toEqual({ tokens: 12, window: 8_000, model: "local:custom-x" });
});

it("keeps an engine-reported window when the turn was not moved to a quick model", () => {
  const selection = { instanceId: "codex", model: "gpt-5.5" };
  expect(contextMeasuredForSelection(selection, { tokens: 40_000, window: 400_000 })).toEqual({
    tokens: 40_000, window: 400_000, model: "codex:gpt-5.5",
  });
  expect(contextMeasuredForSelection(selection, { tokens: 0, window: 400_000 })).toEqual({ tokens: 0, window: 400_000 });
});

it("keeps compaction reachable below small model windows", () => {
  expect(compactBudget(8_000)).toBe(6_400);
  expect(compactBudget(2_000, 20_000)).toBe(1_800);
  expect(compactBudget(100_000, 0.7, 50_000)).toBe(45_000);
});

it("rejects invalid window values and ignores invalid provider readings", () => {
  for (const value of [NaN, Infinity, 0, -1]) {
    expect(() => compactBudget(value)).toThrow();
    expect(contextWindowFor(undefined, undefined, value)).toBe(DEFAULT_CONTEXT_WINDOW);
  }
});

it("prefers measured context, and otherwise estimates without using summed tool-round input", () => {
  expect(shouldCompact({ contextTokens: 1_000, estimatedBytes: 80_000, budget: 8_000, window: 10_000 })).toBe(false);
  expect(shouldCompact({ estimatedBytes: 40_000, budget: 8_000, window: 10_000 })).toBe(true);
});

it("does not let the regrowth floor defer compaction past window headroom", () => {
  expect(shouldCompact({ contextTokens: 9_000, estimatedBytes: 0, budget: 8_000, floor: 8_500, window: 10_000 })).toBe(true);
  expect(shouldCompact({ contextTokens: 8_600, estimatedBytes: 0, budget: 8_000, floor: 8_500, window: 10_000 })).toBe(false);
});

it("does not let the regrowth floor outrun a known native compaction threshold", () => {
  const window = 1_000_000;
  const nativeCompactAt = 200_000;
  const budget = compactBudget(window, undefined, nativeCompactAt);
  expect(budget).toBe(180_000);
  expect(shouldCompact({ contextTokens: 180_000, estimatedBytes: 0, budget, floor: 175_000, window, nativeCompactAt })).toBe(true);
  expect(shouldCompact({ contextTokens: 179_999, estimatedBytes: 0, budget, floor: 175_000, window, nativeCompactAt })).toBe(false);
});

it("times compaction from a driver's reading unless the driver reports it for the meter only", () => {
  const reading = { tokens: 190_000, window: 200_000 };
  // Claude and Codex: the reading is what compaction acts on.
  expect(compactionReading({}, reading)).toBe(reading);
  expect(compactionReading(undefined, reading)).toBe(reading);
  // ACP agents: shown on the meter only.
  expect(compactionReading({ contextReading: "meter" }, reading)).toBeUndefined();
  expect(compactionReading({ contextReading: "meter" }, undefined)).toBeUndefined();
  const window = contextWindowFor("unknown-model", undefined, compactionReading({ contextReading: "meter" }, reading)?.window);
  expect(window).toBe(DEFAULT_CONTEXT_WINDOW);
  expect(shouldCompact({ contextTokens: compactionReading({ contextReading: "meter" }, reading)?.tokens, estimatedBytes: 4_000,
    budget: compactBudget(window), window })).toBe(false);
});
