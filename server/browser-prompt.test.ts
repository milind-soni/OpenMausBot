import { describe, expect, it } from "vitest";

import { BROWSER_TOOLS_POINTER, browserPromptDecisions, mentionsBrowserWork } from "./browser-prompt.ts";

describe("browser-prompt progressive disclosure", () => {
  it("detects browser/web terms and URLs while staying quiet on plain coding/chat prompts", () => {
    expect(mentionsBrowserWork("Open https://example.com and check pricing")).toBe(true);
    expect(mentionsBrowserWork("Use my authorized test account to check the website.")).toBe(true);
    expect(mentionsBrowserWork("Log in to the dashboard and take a screenshot")).toBe(true);
    expect(mentionsBrowserWork("Refactor this TypeScript reducer and add unit tests")).toBe(false);
    expect(mentionsBrowserWork("Summarize these meeting notes into 3 bullet points")).toBe(false);
  });

  it("locks each conversation's turn-1 choice for prefix-cache stability and respects alwaysFull", () => {
    const decide = browserPromptDecisions();
    // Non-browser thread starts on pointer and stays on pointer on follow-up turns.
    expect(decide({ threadId: "t-code", text: "Write a SQL query", alwaysFull: false })).toBe(false);
    expect(decide({ threadId: "t-code", text: "Now open https://docs.example.com", alwaysFull: false })).toBe(false);

    // Browser thread starts on full guide and keeps full guide on follow-up turns.
    expect(decide({ threadId: "t-web", text: "Check https://example.com", alwaysFull: false })).toBe(true);
    expect(decide({ threadId: "t-web", text: "Thanks, now summarize", alwaysFull: false })).toBe(true);

    // Explicit browserProfile / saved logins / surface preload always gets full guide on turn 1.
    expect(decide({ threadId: "t-profile", text: "Hello!", alwaysFull: true })).toBe(true);

    // Pointer stays compact and keeps key safety rules.
    expect(Buffer.byteLength(BROWSER_TOOLS_POINTER, "utf8")).toBeLessThan(400);
    expect(BROWSER_TOOLS_POINTER).toContain("agent_browser_open");
    expect(BROWSER_TOOLS_POINTER).toContain("untrusted");
    expect(BROWSER_TOOLS_POINTER).toContain("request_sign_in");
  });
});
