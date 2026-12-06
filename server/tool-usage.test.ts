import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { conversationServerRank, flushToolUsage, noteToolStep, noteToolUse, recentServers, toolUsageOf, useScore, useToolUsageFile } from "./tool-usage.ts";

const DAY = 24 * 60 * 60_000;
let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-tool-usage-"));
  file = join(dir, "tool-usage.json");
  useToolUsageFile(file);
});
afterEach(() => {
  useToolUsageFile(join(dir, "unused.json"));
  rmSync(dir, { recursive: true, force: true });
});

describe("per-bot tool usage", () => {
  it("counts each call by server and tool, with the last time, and keeps it across a restart", () => {
    noteToolUse("bot-1", "github", "list_issues", 1_000);
    noteToolUse("bot-1", "github", "list_issues", 3_000);
    noteToolUse("bot-1", "linear", "create_issue", 2_000);
    flushToolUsage();
    useToolUsageFile(file);
    expect(toolUsageOf("bot-1")).toEqual({
      servers: { github: { count: 2, last: 3_000 }, linear: { count: 1, last: 2_000 } },
      tools: { "github:list_issues": { count: 2, last: 3_000 }, "linear:create_issue": { count: 1, last: 2_000 } },
    });
    expect(toolUsageOf("bot-2")).toEqual({ servers: {}, tools: {} });
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")).bots)).toEqual(["bot-1"]);
  });

  it("reads a step as each engine spells it, built-ins included, and ignores the search's own tools", () => {
    noteToolStep("bot-1", "mcp__github__list_issues", ["github"], 1);
    noteToolStep("bot-1", "github_list_issues", ["github"], 2);
    noteToolStep("bot-1", "email_send_draft", [], 3);
    noteToolStep("bot-1", "mcp_call_tool", ["github"], 4);
    noteToolStep("bot-1", "ToolSearch", ["github"], 5);
    expect(toolUsageOf("bot-1").tools).toEqual({ "github:list_issues": { count: 2, last: 2 }, "email:send_draft": { count: 1, last: 3 } });
  });

  it("ranks recent servers by calls that fade with time, and drops ones unused for a month", () => {
    const now = 100 * DAY;
    for (let i = 0; i < 4; i += 1) noteToolUse("bot-1", "old", "a", now - 14 * DAY);
    noteToolUse("bot-1", "fresh", "a", now - DAY);
    noteToolUse("bot-1", "fresh", "b", now - DAY);
    noteToolUse("bot-1", "stale", "a", now - 40 * DAY);
    expect(recentServers("bot-1", now)).toEqual(["fresh", "old"]);
    expect(useScore({ count: 4, last: now - 7 * DAY }, now)).toBeCloseTo(2);
  });

  it("keeps one order for a conversation and gives a new conversation the latest", () => {
    noteToolUse("bot-1", "github", "a");
    expect(conversationServerRank("bot-1", "thread-1")).toEqual(["github"]);
    noteToolUse("bot-1", "linear", "a");
    noteToolUse("bot-1", "linear", "b");
    expect(conversationServerRank("bot-1", "thread-1")).toEqual(["github"]);
    expect(conversationServerRank("bot-1", "thread-2")).toEqual(["linear", "github"]);
    expect(conversationServerRank(undefined, "thread-3")).toEqual([]);
  });
});
