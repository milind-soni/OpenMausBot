import { describe, expect, it } from "vitest";

import {
  antigravityChildToolSessionId,
  antigravitySubagentObserver,
  classifyAntigravitySubagentToolCall,
} from "./antigravity-subagents.ts";
import type { AcpSubagentEvent } from "./acp/driver-hooks.ts";

const ROOT = "11111111-2222-4333-8444-555555555555";
const CHILD = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

describe("Antigravity child tool and subagent classification", () => {
  it("recognizes only a foreign child UUID prefix", () => {
    expect(antigravityChildToolSessionId(`${CHILD}:call_1`, ROOT)).toBe(CHILD);
    expect(antigravityChildToolSessionId(`${CHILD}:nested:call_2`, ROOT)).toBe(CHILD);
    expect(antigravityChildToolSessionId(`${ROOT.toUpperCase()}:call_1`, ROOT)).toBeUndefined();
    expect(["call_1", "trajectory:4", `${CHILD}:`, `${CHILD}:   `].map((id) => antigravityChildToolSessionId(id, ROOT)))
      .toEqual([undefined, undefined, undefined, undefined]);
  });

  it("classifies native launches and ignores MCP tools and ordinary swarm actions", () => {
    for (const title of ["Running start_subagent", "Run start_subagent?", "Running invoke_subagent", "Run invoke_subagent?", "Run invoke_subagent"]) {
      expect(classifyAntigravitySubagentToolCall({ sessionUpdate: "tool_call", title, kind: "other", toolCallId: "call-1" })).toBe("subagent");
    }
    expect(classifyAntigravitySubagentToolCall({
      sessionUpdate: "tool_call", title: "Run invoke_subagent", kind: "other", toolCallId: "call-mcp", _meta: { is_mcp_tool_call: true },
    })).toBe("mcp");
    expect(classifyAntigravitySubagentToolCall({
      sessionUpdate: "tool_call", title: "Run swarm", kind: "other", toolCallId: "call-swarm", rawInput: { action: "add", name: "author" },
    })).toBe("subagent");
    expect(classifyAntigravitySubagentToolCall({
      sessionUpdate: "tool_call", title: "Run swarm", kind: "other", toolCallId: "call-status", rawInput: { action: "status" },
    })).toBeUndefined();
    expect(classifyAntigravitySubagentToolCall({
      sessionUpdate: "tool_call", title: "Run invoke_subagent", kind: "execute", toolCallId: "call-exec",
    })).toBeUndefined();
  });

  it("formats swarm board and wait titles while preserving the parent update", () => {
    const observer = antigravitySubagentObserver();
    const emit = () => {};
    const post = observer.observe({
      sessionUpdate: "tool_call", toolCallId: "call-post", title: "Running post_message", kind: "other", rawInput: { channel: "main" },
    }, { sessionId: ROOT, emit });
    expect(post).toMatchObject({ update: { title: "Post to swarm board", kind: "other" } });
    const wait = observer.observe({
      sessionUpdate: "tool_call", toolCallId: "call-wait", title: "Run swarm_wait", kind: "other", rawInput: {},
    }, { sessionId: ROOT, emit });
    expect(wait).toMatchObject({ update: { title: "Wait for swarm board", kind: "think" } });
  });
});

describe("Antigravity live subagent projection", () => {
  it("emits started/updated/completed and suppresses forwarded child tool updates", () => {
    const observer = antigravitySubagentObserver();
    const events: AcpSubagentEvent[] = [];
    const emit = (event: AcpSubagentEvent) => events.push(event);
    const launch = observer.observe({
      sessionUpdate: "tool_call",
      toolCallId: "call-launch",
      title: "Run invoke_subagent",
      kind: "other",
      rawInput: { Subagents: [{ Role: "Researcher", Prompt: "Check the docs" }] },
    }, { sessionId: ROOT, emit });
    expect(launch).toBeUndefined();
    expect(events).toEqual([{
      type: "subagent.started",
      agentId: "call-launch",
      parentItemId: "call-launch",
      description: "Researcher",
      subagentType: "subagent",
      prompt: "Check the docs",
    }]);

    const childCall = observer.observe({
      sessionUpdate: "tool_call",
      toolCallId: `${CHILD}:read`,
      title: "Read file",
      kind: "read",
      rawInput: { path: "/tmp/docs", api_key: "secret-value" },
    }, { sessionId: ROOT, emit });
    expect(childCall).toEqual({ suppress: true });
    const childDone = observer.observe({
      sessionUpdate: "tool_call_update",
      toolCallId: `${CHILD}:read`,
      status: "completed",
      rawOutput: { text: "ok" },
    }, { sessionId: ROOT, emit });
    expect(childDone).toEqual({ suppress: true });
    expect(events).toContainEqual({
      type: "subagent.updated",
      agentId: "call-launch",
      entries: [expect.objectContaining({ kind: "tool", itemId: `${CHILD}:read`, name: "Read file", ok: true })],
    });
    const inputs = events.flatMap((event) => event.type === "subagent.updated"
      ? (event.entries ?? []).flatMap((entry) => entry.kind === "tool" && entry.input ? [entry.input] : [])
      : []);
    expect(inputs.join("\n")).not.toContain("secret-value");

    observer.observe({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-launch",
      status: "completed",
      rawOutput: { conversation_id: CHILD },
    }, { sessionId: ROOT, emit });
    expect(events.some((event) => event.type === "subagent.completed")).toBe(false);
    observer.settle({ ok: true, stopReason: "end_turn", emit });
    expect(events.at(-1)).toEqual({ type: "subagent.completed", agentId: "call-launch", status: "done", output: expect.any(String) });
  });

  it("formats swarm add launches and marks failed launches failed", () => {
    const observer = antigravitySubagentObserver();
    const events: AcpSubagentEvent[] = [];
    const emit = (event: AcpSubagentEvent) => events.push(event);
    const result = observer.observe({
      sessionUpdate: "tool_call",
      toolCallId: "call-swarm",
      title: "Run swarm",
      kind: "other",
      rawInput: { action: "add", name: "author", tasks: ["Write the report"] },
    }, { sessionId: ROOT, emit });
    expect(result).toMatchObject({ update: { title: "Add swarm worker @author", kind: "other" } });
    expect(events[0]).toMatchObject({ type: "subagent.started", agentId: "call-swarm", subagentType: "swarm", description: "Write the report" });
    observer.observe({ sessionUpdate: "tool_call_update", toolCallId: "call-swarm", status: "failed", rawOutput: "boom" }, { sessionId: ROOT, emit });
    expect(events.at(-1)).toMatchObject({ type: "subagent.completed", agentId: "call-swarm", status: "failed" });
  });
});
