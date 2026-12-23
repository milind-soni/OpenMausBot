import { describe, expect, it } from "vitest";

import { BACKGROUND_SYSTEM_PROMPT, backgroundCallOptions } from "./claude-background.ts";

describe("backgroundCallOptions", () => {
  it("leaves thinking to the user's model in a meeting and keeps the call tool-free", () => {
    const options = backgroundCallOptions({ model: "claude-opus-5-5", supports: () => true, isolated: true, effort: null });
    expect(options).not.toHaveProperty("effort");
    expect(options.settings).toEqual({ disableAllHooks: true });
    expect(options.tools).toEqual([]);
    expect(options.strictMcpConfig).toBe(true);
    const selected = backgroundCallOptions({ model: "claude-opus-5-5", supports: () => true, isolated: true, effort: "max" });
    expect(selected.effort).toBe("max");
  });

  it("sends a one-line system prompt instead of Claude Code's agent prompt", () => {
    const options = backgroundCallOptions({ model: "claude-haiku-5-5", supports: () => true, isolated: true });
    expect(options.systemPrompt).toBe(BACKGROUND_SYSTEM_PROMPT);
    expect(Buffer.byteLength(BACKGROUND_SYSTEM_PROMPT)).toBeLessThan(200);
    expect(options.tools).toEqual([]);
  });
});
