import { expect, it } from "vitest";
import { compactBudget, compactionReading, contextWindowFor, knownContextWindow, shouldCompact, DEFAULT_CONTEXT_WINDOW } from "./context-budget.ts";

it("keeps compaction reachable below small model windows", () => {
  expect(compactBudget(8_000)).toBe(6_400);
  expect(compactBudget(2_000, 20_000)).toBe(1_800);
  expect(compactBudget(100_000, 0.7, 50_000)).toBe(45_000);
});

it("takes a model's window from its engine's catalog before its name, and knows none for a model neither names", () => {
  const catalog = { default: "claude-opus-5-6", options: [
    { id: "claude-opus-5-6", label: "Claude Opus 5.6", contextWindow: 1_000_000 },
    { id: "claude-opus-5-5", label: "claude-opus-5-5", custom: true, contextWindow: 500_000 },
    { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
  ] };
  expect(knownContextWindow("claude-opus-5-6", catalog)).toBe(1_000_000);
  expect(knownContextWindow("claude-opus-5-5", catalog)).toBe(500_000);
  expect(knownContextWindow("claude-sonnet-4-6", catalog)).toBe(200_000);
  expect(knownContextWindow("MiniMax-M3", catalog)).toBeUndefined();
  expect(contextWindowFor("claude-opus-5-5", catalog)).toBe(500_000);
  expect(contextWindowFor("claude-opus-5-5", catalog, 200_000)).toBe(200_000);
  expect(contextWindowFor("MiniMax-M3", catalog)).toBe(DEFAULT_CONTEXT_WINDOW);
});

it("uses Grok's 500k window for a size-less reading unless the engine supplies a window", () => {
  const model = "grok-4.6";
  expect(knownContextWindow(model)).toBe(500_000);
  expect(Math.round(390_940 / contextWindowFor(model) * 100)).toBe(78);
  expect(contextWindowFor("grok-4.5")).toBe(500_000);
  expect(contextWindowFor("grok-4.7")).toBe(500_000);
  expect(contextWindowFor("grok-4.60")).toBe(256_000);
  const managed = { default: model, options: [{ id: model, label: model }] };
  expect(contextWindowFor(model, managed)).toBe(256_000);
  expect(contextWindowFor(model, managed, 300_000)).toBe(300_000);
  expect(contextWindowFor("grok-4.6-local")).toBe(256_000);
  const catalog = { default: model, options: [{ id: model, label: "Grok 4.6", contextWindow: 200_000 }] };
  expect(contextWindowFor(model, catalog)).toBe(200_000);
  expect(contextWindowFor(model, catalog, 128_000)).toBe(128_000);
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
