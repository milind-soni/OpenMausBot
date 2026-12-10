import { describe, expect, it } from "vitest";

import { BACKGROUND_SYSTEM_PROMPT, backgroundCallOptions } from "./claude-background.ts";

describe("backgroundCallOptions", () => {
  it("sends a one-line system prompt instead of Claude Code's agent prompt", () => {
    const options = backgroundCallOptions({ model: "claude-haiku-5-5", supports: () => true, isolated: true });
    expect(options.systemPrompt).toBe(BACKGROUND_SYSTEM_PROMPT);
    expect(Buffer.byteLength(BACKGROUND_SYSTEM_PROMPT)).toBeLessThan(200);
    expect(options.tools).toEqual([]);
  });
});
