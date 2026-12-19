import { describe, expect, it } from "vitest";
import { TurnAllowStore, turnAllowToolKey } from "./turn-allow.ts";

describe("turnAllowToolKey", () => {
  it("uses resolved MCP toolAllowKey when available", () => {
    const key = turnAllowToolKey({
      permission: true,
      turnId: "turn-1",
      tool: "mcp__github__list_issues",
      providerInstanceId: "claude",
      toolAllowKey: "mcp:claude:github:list_issues",
    });
    expect(key).toBe("mcp:claude:github:list_issues");
  });

  it("derives a provider-scoped key for built-in tools", () => {
    const key = turnAllowToolKey({
      permission: true,
      turnId: "turn-1",
      tool: "Read",
      providerInstanceId: "claude",
    });
    expect(key).toBe("tool:claude:read");
  });

  it("refuses outbound tools, ask-a-person tools, sandbox widenings, local-computer, and guest/link turns", () => {
    const base = { permission: true, turnId: "turn-1", tool: "Read", providerInstanceId: "claude" };
    for (const tool of ["exec", "Bash", "other", "mcp__unknown__read"]) expect(turnAllowToolKey({ ...base, tool })).toBeNull();
    expect(turnAllowToolKey({ ...base, permission: false })).toBeNull();
    expect(turnAllowToolKey({ ...base, turnId: "" })).toBeNull();
    expect(turnAllowToolKey({ ...base, tool: "AskUserQuestion" })).toBeNull();
    expect(turnAllowToolKey({ ...base, tool: "mcp__gmail__send_email" })).toBeNull();
    expect(turnAllowToolKey({ ...base, requiresExplicitApproval: true })).toBeNull();
    expect(turnAllowToolKey({ ...base, approvalScope: "local-computer" })).toBeNull();
    expect(turnAllowToolKey({ ...base, guestDriven: true })).toBeNull();
    expect(turnAllowToolKey({ ...base, linkHeld: true })).toBeNull();
  });
});

describe("TurnAllowStore", () => {
  it("keeps composite identifiers separate when clearing or consuming requests", () => {
    const store = new TurnAllowStore();
    store.grant("a:b", "c", "read");
    store.stagePending("a:b", "c", "turn", "read");
    expect(store.allows("a", "b:c", "read")).toBe(false);
    expect(store.consumePending("a", "b:c")).toBeUndefined();
    store.clearTurn("a");
    expect(store.allows("a:b", "c", "read")).toBe(true);
  });

  it("allows matching tool calls only within the granted thread and turn", () => {
    const store = new TurnAllowStore();
    store.grant("thread-1", "turn-1", "tool:claude:read");

    expect(store.allows("thread-1", "turn-1", "tool:claude:read")).toBe(true);
    expect(store.allows("thread-1", "turn-1", "tool:claude:bash")).toBe(false);
    expect(store.allows("thread-1", "turn-2", "tool:claude:read")).toBe(false);
    expect(store.allows("thread-2", "turn-1", "tool:claude:read")).toBe(false);
  });

  it("clears grants and pending entries when the turn ends", () => {
    const store = new TurnAllowStore();
    store.stagePending("thread-1", "req-1", "turn-1", "tool:claude:read");
    store.grant("thread-1", "turn-1", "tool:claude:read");
    store.grant("thread-1", "turn-2", "tool:claude:grep");

    store.clearTurn("thread-1", "turn-1");
    expect(store.allows("thread-1", "turn-1", "tool:claude:read")).toBe(false);
    expect(store.consumePending("thread-1", "req-1")).toBeUndefined();
    expect(store.allows("thread-1", "turn-2", "tool:claude:grep")).toBe(true);

    store.clearTurn("thread-1");
    expect(store.allows("thread-1", "turn-2", "tool:claude:grep")).toBe(false);
  });

  it("consumes staged pending metadata once", () => {
    const store = new TurnAllowStore();
    store.stagePending("thread-1", "req-1", "turn-1", "tool:claude:read");
    expect(store.consumePending("thread-1", "req-1")).toEqual({
      threadId: "thread-1",
      turnId: "turn-1",
      toolKey: "tool:claude:read",
    });
    expect(store.consumePending("thread-1", "req-1")).toBeUndefined();
  });
});

import { autoVerdict } from "./auto-approve.ts";

describe("autoVerdict with turnAllowed", () => {
  it("approves matching non-outbound tools for the current request", () => {
    expect(autoVerdict("ask", "Read", { turnAllowed: true })).toEqual({
      approve: "approved Read (this request)",
      source: "turn-allow",
    });
  });

  it("never overrides ask-a-person, sandbox widening, or outbound guards", () => {
    expect(autoVerdict("ask", "AskUserQuestion", { turnAllowed: true })).toEqual({
      approve: null,
      source: "no-grant",
    });
    expect(autoVerdict("ask", "Bash", { turnAllowed: true, requiresExplicitApproval: true })).toEqual({
      approve: null,
      source: "explicit-approval-block",
    });
    expect(autoVerdict("ask", "mcp__gmail__send_email", { turnAllowed: true })).toEqual({
      approve: null,
      source: "outbound-guard",
    });
  });
});
