import { afterEach, describe, expect, it, vi } from "vitest";

import {
  antigravityChildToolSessionId,
  antigravityUpdateSteps,
  createAntigravityUpdateStepsFilter,
} from "./antigravity-plan-updates.ts";
import { antigravityUpdateFilter } from "./antigravity.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("antigravityChildToolSessionId", () => {
  const root = "11111111-2222-4333-8444-555555555555";
  const child = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const nested = "ffffffff-0000-4111-8222-333333333333";

  it("detects UUID-prefixed forwarded child toolCallIds and ignores root or non-UUID ids", () => {
    expect(antigravityChildToolSessionId(`${child}:call_1`, root)).toBe(child);
    expect(antigravityChildToolSessionId(`${child}:${nested}:call_2`, root)).toBe(child);
    expect(antigravityChildToolSessionId(`${child}:call_1`)).toBe(child);

    expect(antigravityChildToolSessionId(`${root}:call_1`, root)).toBeUndefined();
    expect(antigravityChildToolSessionId(`${root.toUpperCase()}:call_1`, root)).toBeUndefined();
    expect(antigravityChildToolSessionId("call_1", root)).toBeUndefined();
    expect(antigravityChildToolSessionId("trajectory:4", root)).toBeUndefined();
    expect(antigravityChildToolSessionId(`${child}:`, root)).toBeUndefined();
    expect(antigravityChildToolSessionId(`${child}:   `, root)).toBeUndefined();
    expect(antigravityChildToolSessionId(undefined, root)).toBeUndefined();
  });
});

describe("antigravityUpdateSteps", () => {
  it("maps step titles and statuses into ACP plan entries", () => {
    expect(antigravityUpdateSteps({
      steps: [
        { title: "Inspect files", status: "done" },
        { title: "Write patch", status: "in_progress" },
        { title: "Run tests" },
        { title: "Skip invalid status", status: 42 },
        { title: "Custom status", status: "cancelled" },
        null,
        { status: "done" },
      ],
    })).toEqual([
      { content: "Inspect files", priority: "medium", status: "completed" },
      { content: "Write patch", priority: "medium", status: "in_progress" },
      { content: "Run tests", priority: "medium", status: "pending" },
      { content: "Skip invalid status", priority: "medium", status: "pending" },
      { content: "Custom status", priority: "medium", status: "cancelled" },
    ]);
    expect(antigravityUpdateSteps({ steps: [] })).toEqual([]);
    expect(antigravityUpdateSteps({})).toBeUndefined();
    expect(antigravityUpdateSteps(null)).toBeUndefined();
  });
});

describe("createAntigravityUpdateStepsFilter", () => {
  const root = "11111111-2222-4333-8444-555555555555";
  const child = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

  it("rewrites Run update_steps with steps into ACP plan updates and suppresses id-only follow-ups", () => {
    const filter = createAntigravityUpdateStepsFilter(() => true);

    expect(filter({
      sessionUpdate: "tool_call",
      toolCallId: "steps_1",
      title: "Run update_steps",
      kind: "other",
      status: "pending",
    }, root)).toBeNull();

    expect(filter({
      sessionUpdate: "tool_call_update",
      toolCallId: "steps_1",
      status: "in_progress",
      rawInput: { steps: [{ title: "Step A", status: "done" }, { title: "Step B", status: "in_progress" }] },
    }, root)).toEqual({
      sessionUpdate: "plan",
      entries: [
        { content: "Step A", priority: "medium", status: "completed" },
        { content: "Step B", priority: "medium", status: "in_progress" },
      ],
    });

    expect(filter({
      sessionUpdate: "tool_call_update",
      toolCallId: "steps_1",
      status: "completed",
    }, root)).toBeNull();

    // Once completed, the same id is no longer suppressed if reused by a different tool.
    const unrelated = { sessionUpdate: "tool_call_update", toolCallId: "steps_1", title: "Read file", status: "completed" };
    expect(filter(unrelated, root)).toEqual(unrelated);
  });

  it("matches undefined or null kind, ignores non-other kinds, and ignores forwarded child calls", () => {
    const filter = createAntigravityUpdateStepsFilter(() => true);

    expect(filter({
      sessionUpdate: "tool_call",
      toolCallId: "steps_undef",
      title: "Run update_steps",
      rawInput: { steps: [{ title: "First" }] },
    }, root)).toEqual({
      sessionUpdate: "plan",
      entries: [{ content: "First", priority: "medium", status: "pending" }],
    });

    expect(filter({
      sessionUpdate: "tool_call",
      toolCallId: "steps_null",
      title: "Run update_steps",
      kind: null,
      rawInput: { steps: [{ title: "Second", status: "done" }] },
    }, root)).toEqual({
      sessionUpdate: "plan",
      entries: [{ content: "Second", priority: "medium", status: "completed" }],
    });

    const wrongKind = {
      sessionUpdate: "tool_call",
      toolCallId: "steps_edit",
      title: "Run update_steps",
      kind: "edit",
      rawInput: { steps: [{ title: "Not a plan" }] },
    };
    expect(filter(wrongKind, root)).toEqual(wrongKind);

    const childCall = {
      sessionUpdate: "tool_call",
      toolCallId: `${child}:steps_1`,
      title: "Run update_steps",
      kind: "other",
      rawInput: { steps: [{ title: "Child step", status: "in_progress" }] },
    };
    expect(filter(childCall, root)).toEqual(childCall);
  });

  it("passes raw Run update_steps through untouched when plan lines are disabled", () => {
    const filter = createAntigravityUpdateStepsFilter(() => false);
    const call = {
      sessionUpdate: "tool_call",
      toolCallId: "steps_1",
      title: "Run update_steps",
      kind: "other",
      rawInput: { steps: [{ title: "Visible tool call", status: "in_progress" }] },
    };
    const done = { sessionUpdate: "tool_call_update", toolCallId: "steps_1", status: "completed" };
    expect(filter(call, root)).toEqual(call);
    expect(filter(done, root)).toEqual(done);
  });
});

describe("antigravityUpdateFilter", () => {
  it("resets runStart even when a follow-up update_steps frame is suppressed so post-tool &_a_m_p_;_ is still stripped", () => {
    vi.stubEnv("OMB_ACP_PLAN_LINES", "1");
    const filter = antigravityUpdateFilter();

    expect(filter({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Before" } }))
      .toEqual({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Before" } });

    expect(filter({
      sessionUpdate: "tool_call",
      toolCallId: "steps_1",
      title: "Run update_steps",
      kind: "other",
      rawInput: { steps: [{ title: "Check", status: "in_progress" }] },
    })).toEqual({
      sessionUpdate: "plan",
      entries: [{ content: "Check", priority: "medium", status: "in_progress" }],
    });

    expect(filter({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Mid" } }))
      .toEqual({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Mid" } });

    // Suppressed id-only completion frame must still reset runStart to true.
    expect(filter({
      sessionUpdate: "tool_call_update",
      toolCallId: "steps_1",
      status: "completed",
    })).toBeNull();

    expect(filter({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "&_a_m_p_;_After suppressed update" },
    })).toEqual({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "After suppressed update" },
    });
  });

  it("leaves Run update_steps untouched when OMB_ACP_PLAN_LINES=0", () => {
    vi.stubEnv("OMB_ACP_PLAN_LINES", "0");
    const filter = antigravityUpdateFilter();
    const call = {
      sessionUpdate: "tool_call",
      toolCallId: "steps_1",
      title: "Run update_steps",
      kind: "other",
      rawInput: { steps: [{ title: "Keep raw", status: "done" }] },
    };
    expect(filter(call)).toEqual(call);
  });
});
