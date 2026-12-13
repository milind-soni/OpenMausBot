import { describe, expect, it } from "vitest";
import { claudeContextBreakdown, liveContextBreakdown } from "./claude-context-usage.ts";

// The answer Claude Code 2.1.325 gives to get_context_usage, without the fields this module does not read.
const answer = {
  categories: [
    { id: "system_prompt", name: "System prompt", tokens: 1929, color: "promptBorder", kind: "used" },
    { id: "system_tools", name: "System tools", tokens: 8165, color: "inactive", kind: "used" },
    { id: "system_tools_deferred", name: "System tools (deferred)", tokens: 13263, color: "inactive", isDeferred: true, kind: "deferred" },
    { id: "memory_files", name: "Memory files", tokens: 640, color: "claude", kind: "used" },
    { id: "skills", name: "Skills", tokens: 2064, color: "warning", kind: "used" },
    { id: "messages", name: "Messages", tokens: 5200, color: "purple", kind: "used" },
    { id: "autocompact_buffer", name: "Autocompact buffer", tokens: 33000, color: "inactive", kind: "buffer" },
    { id: "free_space", name: "Free space", tokens: 949002, color: "promptBorder", kind: "free" },
  ],
  totalTokens: 17998, maxTokens: 1000000, rawMaxTokens: 1000000, percentage: 2, model: "claude-opus-5-5",
  autoCompactThreshold: 967000, isAutoCompactEnabled: true,
  messageBreakdown: {
    toolCallTokens: 900, toolResultTokens: 3100, attachmentTokens: 0, assistantMessageTokens: 700, userMessageTokens: 500,
    redirectedContextTokens: 0, unattributedTokens: 0, toolCallsByType: [], attachmentsByType: [],
  },
  apiUsage: null,
};
const breakdown = {
  tokens: 17998, window: 1000000,
  categories: [
    { id: "system_prompt", kind: "used", tokens: 1929 },
    { id: "system_tools", kind: "used", tokens: 8165 },
    { id: "memory_files", kind: "used", tokens: 640 },
    { id: "skills", kind: "used", tokens: 2064 },
    { id: "messages", kind: "used", tokens: 5200 },
    { id: "autocompact_buffer", kind: "buffer", tokens: 33000 },
    { id: "free_space", kind: "free", tokens: 949002 },
  ],
  messages: { toolCalls: 900, toolResults: 3100, attachments: 0, assistant: 700, user: 500 },
  autoCompact: true, autoCompactAt: 967000,
};

/** A live session whose CLI answers `getContextUsage` with `reply`. */
function session(reply: () => Promise<unknown>, alive = { closing: false, exitCode: null as number | null }) {
  const asked: unknown[] = [];
  return {
    asked,
    session: { closing: alive.closing, child: { exitCode: alive.exitCode }, query: { getContextUsage: (opts?: unknown) => { asked.push(opts); return reply(); } } },
  };
}

describe("claudeContextBreakdown", () => {
  it("keeps the engine's rows and leaves out the tool schemas held outside the window", () => {
    expect(claudeContextBreakdown(answer)).toEqual(breakdown);
  });

  it("reports no compaction threshold when the engine does not compact by itself", () => {
    const { messageBreakdown: _parts, ...rest } = answer;
    expect(claudeContextBreakdown({ ...rest, isAutoCompactEnabled: false })).toEqual({
      tokens: breakdown.tokens, window: breakdown.window, categories: breakdown.categories, autoCompact: false,
    });
  });

  it("gives nothing rather than a partial count", () => {
    expect(claudeContextBreakdown(null)).toBeNull();
    expect(claudeContextBreakdown({ ...answer, maxTokens: 0 })).toBeNull();
    expect(claudeContextBreakdown({ ...answer, categories: [{ name: "Messages", tokens: 5200, kind: "used" }] })).toBeNull();
    expect(claudeContextBreakdown({ ...answer, categories: [{ id: "messages", tokens: "many", kind: "used" }] })).toBeNull();
    expect(claudeContextBreakdown({ ...answer, categories: [answer.categories[2]] })).toBeNull();
  });
});

describe("liveContextBreakdown", () => {
  it("asks the SDK for the summary count and reads the CLI's answer", async () => {
    const { session: live, asked } = session(async () => answer);
    await expect(liveContextBreakdown(live)).resolves.toEqual(breakdown);
    expect(asked).toEqual([{ detail: "summary" }]);
  });

  it("only asks the live session for the selected model", async () => {
    const { session: live, asked } = session(async () => answer);
    const model = "claude-opus-5-5";
    const running = { ...live, model };
    await expect(liveContextBreakdown(running, undefined, "claude-sonnet-5-5")).resolves.toBeNull();
    expect(asked).toEqual([]);
    await expect(liveContextBreakdown(running, undefined, model)).resolves.toEqual(breakdown);
  });

  it("has no breakdown from a CLI that does not know the request", async () => {
    const { session: live } = session(async () => { throw new Error("Unsupported control request subtype: get_context_usage"); });
    await expect(liveContextBreakdown(live)).resolves.toBeNull();
  });

  it("has no breakdown without a live session, or once the caller stopped waiting", async () => {
    await expect(liveContextBreakdown(undefined)).resolves.toBeNull();
    const closing = session(async () => answer, { closing: true, exitCode: null });
    await expect(liveContextBreakdown(closing.session)).resolves.toBeNull();
    expect(closing.asked).toEqual([]);
    const exited = session(async () => answer, { closing: false, exitCode: 0 });
    await expect(liveContextBreakdown(exited.session)).resolves.toBeNull();
    const stop = new AbortController();
    const waiting = session(() => new Promise(() => {}));
    const abandoned = liveContextBreakdown(waiting.session, stop.signal);
    stop.abort();
    await expect(abandoned).resolves.toBeNull();
    await expect(liveContextBreakdown(waiting.session, stop.signal)).resolves.toBeNull();
    expect(waiting.asked).toHaveLength(1);
  });
});
