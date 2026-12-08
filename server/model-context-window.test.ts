import { describe, expect, it } from "vitest";
import { modelContextWindow, snapshotContextWindow } from "./model-context-window.ts";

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

  it("reads a bare Grok id from xAI, and a prefixed id from that provider", () => {
    // grok-4.5 is 500k on xAI. AIHubMix lists 1M; that row is not the vendor's.
    expect(modelContextWindow("grok-4.5")).toBe(500_000);
    expect(modelContextWindow("grok-4.6")).toBe(500_000);
    expect(modelContextWindow("grok-4.7")).toBe(500_000);
    expect(modelContextWindow("xai/grok-4.6")).toBe(500_000);
    expect(modelContextWindow("opencode/grok-4.6")).toBe(500_000);
    expect(modelContextWindow("opencode-go/grok-4.6")).toBe(500_000);
    expect(modelContextWindow("azure/grok-4.6")).toBe(200_000);
    // A custom prefix with no catalog row still gets the Grok window. A listed publisher row stays its own.
    expect(modelContextWindow("other/grok-4.5")).toBe(500_000);
    expect(modelContextWindow("other/grok-4.7")).toBe(500_000);
    expect(modelContextWindow("other/grok-not-listed")).toBe(256_000);
    expect(Math.round((390_940 / modelContextWindow("grok-4.6")!) * 100)).toBe(78);
  });

  it("uses xAI for a bare id, and OpenCode only when its two rows agree", () => {
    const providers = {
      xai: { models: { "grok-4.5": { limit: { context: 500_000 } } } },
      opencode: { models: {
        "grok-4.5": { limit: { context: 1_000_000 } },
        "grok-4.6": { limit: { context: 500_000 } },
        "grok-split": { limit: { context: 500_000 } },
        "grok-only-one": { limit: { context: 500_000 } },
      } },
      "opencode-go": { models: {
        "grok-4.5": { limit: { context: 200_000 } },
        "grok-4.6": { limit: { context: 500_000 } },
        "grok-split": { limit: { context: 200_000 } },
      } },
      azure: { models: { "grok-4.6": { limit: { context: 200_000 } } } },
    };
    expect(snapshotContextWindow("grok-4.5", providers)).toBe(500_000);
    expect(snapshotContextWindow("grok-4.6", providers)).toBe(500_000);
    expect(snapshotContextWindow("grok-split", providers)).toBeUndefined();
    expect(snapshotContextWindow("grok-only-one", providers)).toBeUndefined();
    expect(snapshotContextWindow("grok-missing", providers)).toBeUndefined();
    expect(snapshotContextWindow("azure/grok-4.6", providers)).toBe(200_000);
    expect(snapshotContextWindow("other/grok-4.5", providers)).toBeUndefined();
  });

  it("leaves prefixed ids that are not Grok to the family fallback", () => {
    expect(modelContextWindow("anthropic/claude-sonnet-4-6")).toBe(200_000);
    expect(modelContextWindow("google/gemini-2.5-flash")).toBe(1_000_000);
    expect(modelContextWindow("opencode-go/deepseek-v4.1-flash")).toBeUndefined();
    expect(snapshotContextWindow("opencode-go/deepseek-v4.1-flash", {
      "opencode-go": { models: { "deepseek-v4.1-flash": { limit: { context: 1_000_000 } } } },
    })).toBeUndefined();
  });
});
