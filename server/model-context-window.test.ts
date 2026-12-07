import { describe, expect, it } from "vitest";
import { modelContextWindow } from "./model-context-window.ts";

describe("model context window fallback", () => {
  it("knows the common families and stays silent otherwise", () => {
    expect(modelContextWindow("claude-sonnet-5")).toBe(200_000);
    expect(modelContextWindow("claude-sonnet-5-5")).toBe(1_000_000);
    expect(modelContextWindow("claude-sonnet-5.5")).toBe(1_000_000);
    expect(modelContextWindow("openrouter/anthropic/claude-sonnet-5-5")).toBe(1_000_000);
    expect(modelContextWindow("anthropic.claude-sonnet-5-5")).toBe(1_000_000);
    expect(modelContextWindow("claude-sonnet-5-50")).toBe(200_000);
    expect(modelContextWindow("claude-sonnet-5-5-local")).toBe(200_000);
    expect(modelContextWindow("claude-sonnet-5-5garbage")).toBe(200_000);
    expect(modelContextWindow("omlx::claude-sonnet-5-5")).toBe(200_000);
    expect(modelContextWindow("claude-opus-5")).toBe(200_000);
    expect(modelContextWindow("claude-opus-5-5")).toBe(1_000_000);
    expect(modelContextWindow("claude-opus-5.5")).toBe(1_000_000);
    expect(modelContextWindow("openrouter/anthropic/claude-opus-5-5")).toBe(1_000_000);
    expect(modelContextWindow("anthropic.claude-opus-5-5")).toBe(1_000_000);
    expect(modelContextWindow("claude-opus-5-50")).toBe(200_000);
    expect(modelContextWindow("claude-opus-5-5-local")).toBe(200_000);
    expect(modelContextWindow("claude-opus-5-5garbage")).toBe(200_000);
    expect(modelContextWindow("omlx::claude-opus-5-5")).toBe(200_000);
    expect(modelContextWindow("claude-opus-5[1m]")).toBe(1_000_000);
    expect(modelContextWindow("claude-fable-5-2")).toBe(1_000_000);
    expect(modelContextWindow("claude-fable-5.2")).toBe(1_000_000);
    expect(modelContextWindow("openrouter/anthropic/claude-fable-5.2")).toBe(1_000_000);
    expect(modelContextWindow("anthropic.claude-fable-5-2")).toBe(1_000_000);
    expect(modelContextWindow("claude-fable-5-20")).toBe(200_000);
    expect(modelContextWindow("claude-fable-5-2-local")).toBe(200_000);
    expect(modelContextWindow("omlx::claude-fable-5-2")).toBe(200_000);
    expect(modelContextWindow("claude-fable-5-1")).toBe(200_000);
    expect(modelContextWindow("claude-fable-5")).toBe(200_000);
    expect(modelContextWindow("gpt-5.6-sol")).toBe(272_000);
    expect(modelContextWindow("gpt-4.1-mini")).toBe(1_000_000);
    expect(modelContextWindow("gemini-2.5-pro")).toBe(1_000_000);
    expect(modelContextWindow("grok-4.7")).toBe(500_000);
    expect(modelContextWindow("grok-4")).toBe(256_000);
    expect(modelContextWindow("MiniMax-M3")).toBeUndefined();
    expect(modelContextWindow(undefined)).toBeUndefined();
  });

  it("reads Grok 4.5, 4.6 and 4.7 from the catalog instead of the 256k family fallback", () => {
    expect(modelContextWindow("grok-4.5")).toBe(500_000);
    expect(modelContextWindow("grok-4.6")).toBe(500_000);
    expect(modelContextWindow("grok-4.7")).toBe(500_000);
    expect(modelContextWindow("xai/grok-4.6")).toBe(500_000);
    expect(modelContextWindow("opencode-go/grok-4.6")).toBe(500_000);
    expect(Math.round((390_940 / modelContextWindow("grok-4.6")!) * 100)).toBe(78);
  });
});
