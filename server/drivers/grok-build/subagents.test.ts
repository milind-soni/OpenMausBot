import { describe, expect, it } from "vitest";
import { observeAcpTurnUpdate, type AcpTurnObserverEvent } from "../acp/turn-observer.ts";
import { trackSuppressedToolUpdate, type AcpTurn } from "../acp/turn-state.ts";
import { interactionUpdates, type AcpUpdate, type GrokBuildSubagentUpdate } from "./acp-updates.ts";
import { createGrokBuildSubagentObserver } from "./subagents.ts";

const taskMeta = { grokBuild: { toolType: "task" } };
const success = (value = {}) => ({ status: "success", value: { isBackground: false, agentId: "sdk-id", ...value } });

function observe() {
  const events: AcpTurnObserverEvent[] = [];
  const observer = createGrokBuildSubagentObserver()({
    instanceId: "inst", env: {}, turn: { threadId: "thread", text: "go", cwd: "/w" },
    sessionId: () => "session", emit: (event) => events.push(event),
  })!;
  const update = (frame: AcpUpdate) => observer.onUpdate!(frame, { sessionId: "session" });
  const start = (toolCallId: string, rawInput?: unknown) => update({
    sessionUpdate: "tool_call", status: "in_progress", toolCallId, rawInput, _meta: taskMeta,
  });
  const finish = (toolCallId: string, rawOutput: unknown = success(), status = "completed") => update({
    sessionUpdate: "tool_call_update", status, toolCallId, rawOutput, _meta: taskMeta,
  });
  const delta = (toolCallId: string, subagentUpdate: GrokBuildSubagentUpdate) => update({
    sessionUpdate: "tool_call_update", toolCallId, _meta: { grokBuild: { subagentUpdate } },
  });
  const text = (id: string, value: string) => delta(id, { kind: "text", text: value });
  const settle = (ok = true, stopReason: string | null = null) => observer.onSettle!({ ok, stopReason });
  return { events, observer, update, start, finish, delta, text, settle };
}

describe("Grok Build subagents", () => {
  it("preserves active runningTools on suppressed deltas without re-adding completed or backgrounded tasks", () => {
    const { observer, events, update } = observe();
    const current: Pick<AcpTurn, "runningTools" | "ownScreen" | "ownScreenToolIds"> = {
      runningTools: new Set(["parent"]), ownScreen: new Set(), ownScreenToolIds: new Set(),
    };
    const [frame] = interactionUpdates({
      type: "tool-call-delta", modelCallId: "m", callId: "parent", taskUpdate: { type: "thinking-delta", text: "private" },
    });
    const projected = observeAcpTurnUpdate(observer, frame!, "session");
    expect(projected).toBeNull();
    trackSuppressedToolUpdate(current as AcpTurn, frame!, frame!, projected, false);
    expect(current.runningTools).toEqual(new Set(["parent"]));
    current.runningTools.delete("parent");
    trackSuppressedToolUpdate(current as AcpTurn, frame!, frame!, projected, false);
    expect(current.runningTools).toEqual(new Set());
    expect(update({ sessionUpdate: "tool_call", title: "task", toolCallId: "parent" })).toBeUndefined();
    expect(events).toEqual([]);
  });

  it("buffers early deltas under the true metadata and ignores duplicate and late events", () => {
    const { events, start, finish, text, delta, settle } = observe();
    expect(text("a", "First")).toBeNull();
    expect(delta("a", { kind: "heartbeat" })).toBeNull();
    expect(text("a", " second")).toBeNull();
    expect(events).toEqual([]);
    expect(start("a", {
      description: "Research", prompt: "Check the logs", model: "auto", subagentType: { kind: "custom", name: "Scout" },
    })).toBeUndefined();
    start("a", { description: "Duplicate" });
    expect(finish("a")).toBeUndefined();
    finish("a", null, "failed");
    start("a");
    expect(text("a", "late")).toBeNull();
    settle();
    expect(events).toEqual([
      { type: "subagent.started", agentId: "a", parentItemId: "a", description: "Research", prompt: "Check the logs", model: "auto", subagentType: "Scout" },
      { type: "subagent.updated", agentId: "a", liveText: "First" },
      { type: "subagent.updated", agentId: "a" },
      { type: "subagent.updated", agentId: "a", liveText: "First second" },
      { type: "subagent.updated", agentId: "a", liveText: "", entries: [{ kind: "text", text: "First second" }] },
      { type: "subagent.completed", agentId: "a", status: "done", output: "First second" },
    ]);
  });

  it("synthesizes one start when a foreground completion arrives alone", () => {
    const { events, text, finish, start } = observe();
    text("orphan", "before");
    finish("orphan", { status: "error", error: { message: "Read refused" } });
    start("orphan");
    finish("orphan");
    expect(events).toEqual([
      { type: "subagent.started", agentId: "orphan", parentItemId: "orphan", description: "Subagent" },
      { type: "subagent.updated", agentId: "orphan", liveText: "before" },
      { type: "subagent.updated", agentId: "orphan", liveText: "", entries: [{ kind: "text", text: "before" }] },
      { type: "subagent.completed", agentId: "orphan", status: "failed", output: "Read refused" },
    ]);
  });

  it("prefers the final assistant message over a suffix, then falls back to streamed text", () => {
    const { events, start, finish, text, delta } = observe();
    const cases = [
      { steps: [{ assistantMessage: { text: "first" } }, { assistantMessage: { text: "final" } }, { thinkingMessage: { text: "hidden" } }], output: "final" },
      { steps: [{ type: "assistantMessage", message: { text: "answer" } }], output: "answer" },
      { steps: [null, { type: "thinkingMessage", message: { text: "hidden" } }], output: "suffix" },
    ];
    for (const { steps, output } of cases) {
      start(output);
      text(output, "draft");
      finish(output, success({ resultSuffix: "suffix", conversationSteps: steps }));
      expect(events.at(-1)).toEqual({ type: "subagent.completed", agentId: output, status: "done", output });
    }
    start("fallback");
    text("fallback", "read it");
    delta("fallback", { kind: "tool_started", callId: "r", title: "read", rawInput: {} });
    finish("fallback");
    expect(events.at(-1)).toMatchObject({ status: "done", output: "read it" });
  });

  it.each([
    { ok: true, reason: null, status: "done" },
    { ok: true, reason: "end_turn", status: "done" },
    { ok: true, reason: "cancelled", status: "failed" },
    { ok: false, reason: "cancelled", status: "failed" },
    { ok: false, reason: null, status: "failed" },
    { ok: true, reason: "max_tokens", status: "failed" },
  ])("settles a background task once as $status for ok=$ok and reason=$reason", ({ ok, reason, status }) => {
    const { events, start, finish, text, settle } = observe();
    start("bg");
    start("fg");
    const handoff = success({ isBackground: true });
    expect(finish("bg", handoff)).toBeUndefined();
    start("bg");
    finish("bg", handoff);
    finish("bg");
    expect(text("bg", "after handoff")).toBeNull();
    expect(events.at(-1)).toEqual({ type: "subagent.updated", agentId: "bg", liveText: "after handoff" });
    expect(events.filter((event) => event.type === "subagent.completed")).toEqual([]);
    settle(ok, reason);
    const count = events.length;
    settle();
    start("late");
    finish("fg");
    expect(text("bg", "too late")).toBeNull();
    expect(events).toHaveLength(count);
    expect(events.filter((event) => event.type === "subagent.completed")).toEqual([
      { type: "subagent.completed", agentId: "bg", status, ...(status === "done" ? { output: "after handoff" } : {}) },
      { type: "subagent.completed", agentId: "fg", status: "failed" },
    ]);
  });

  it("settles a backgrounded task as failed when a later error update arrives", () => {
    const { events, start, finish, text, settle } = observe();
    start("bg");
    finish("bg", success({ isBackground: true }));
    text("bg", "working");
    finish("bg", { status: "error", error: { message: "child crashed" } });
    settle(true, "end_turn");
    expect(events.filter((event) => event.type === "subagent.completed")).toEqual([
      { type: "subagent.completed", agentId: "bg", status: "failed", output: "child crashed" },
    ]);
  });

  it("requires both a successful tool update and a successful result for handoff", () => {
    const { events, start, finish } = observe();
    start("a");
    finish("a", success({ isBackground: true }), "failed");
    expect(events.at(-1)).toMatchObject({ type: "subagent.completed", agentId: "a", status: "failed" });
    start("b");
    finish("b", { value: { isBackground: true } });
    expect(events.at(-1)).toMatchObject({ type: "subagent.completed", agentId: "b", status: "done" });
  });

  it("redacts metadata, split text, nested tools and results before publishing activity", () => {
    const { events, start, finish, delta, text } = observe();
    const secret = "synthetic-value";
    const words = "password=" + secret;
    text("a", "password=");
    text("a", secret);
    delta("a", { kind: "tool_started", callId: "tool", title: words, rawInput: { token: secret } });
    start("a", { description: words, prompt: words, model: words, subagentType: { name: words } });
    text("a", "more");
    delta("a", { kind: "tool_completed", callId: "tool", title: words, ok: false, rawOutput: { error: words } });
    finish("a", { status: "error", error: { message: words } });
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(events[0]).toMatchObject({ description: expect.stringContaining("redacted"), prompt: expect.stringContaining("redacted") });
    expect(events.at(-2)).toMatchObject({ liveText: "", entries: [
      { kind: "text", text: "more" }, { kind: "tool", itemId: "tool", ok: false, output: expect.stringContaining("redacted") },
    ] });
    expect(events.at(-1)).toMatchObject({ status: "failed", output: expect.stringContaining("redacted") });
  });

  it("redacts across the live-text limit before clipping early and in-order chunks", () => {
    const { events, start, finish, text } = observe();
    const padding = "x".repeat(16_370) + " ";
    const token = "sk-" + "z".repeat(32);
    text("early", padding + token);
    start("early");
    finish("early");
    start("active");
    text("active", padding);
    text("active", token);
    finish("active");
    const transcript = JSON.stringify(events);
    expect(transcript.includes("sk-zz")).toBe(false);
    expect(transcript.includes("redacted")).toBe(true);
  });

  it("stops appending after an oversized heavily redacted chunk until flush resets truncation", () => {
    const { events, start, finish, delta, text } = observe();
    const oversized = ("sk-" + "a".repeat(32) + " ").repeat(500) + "sk-" + "b".repeat(20);
    const suffix = "C".repeat(20);
    text("early", oversized);
    text("early", suffix);
    start("early");
    finish("early");
    start("active");
    text("active", oversized);
    text("active", suffix);
    delta("active", { kind: "tool_started", callId: "t1", title: "read", rawInput: {} });
    text("active", "after flush");
    finish("active");
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(suffix);
    expect(serialized).not.toContain("sk-aa");
    expect(serialized).not.toContain("sk-bb");
    expect(events.at(-1)).toEqual({ type: "subagent.completed", agentId: "active", status: "done", output: "after flush" });
  });

  it("redacts an oversized chunk together with the preceding chunk for active and early deltas", () => {
    const { events, start, finish, text } = observe();
    const oversizedTail = "prefix.sk-" + "a".repeat(32) + ".private-tail " + "x".repeat(17_000);
    text("early", "password=");
    text("early", oversizedTail);
    start("early");
    finish("early");
    start("active");
    text("active", "password=");
    text("active", oversizedTail);
    finish("active");
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("prefix.");
    expect(serialized).not.toContain("private-tail");
    expect(serialized).not.toContain("sk-aa");
    expect(serialized).toContain("redacted");
  });

  it("bounds early activity by call and delta count, freeing a slot on start", () => {
    const { events, start, text } = observe();
    for (let i = 0; i < 70; i++) text("0", "x");
    for (let i = 1; i <= 32; i++) text(String(i), "first");
    expect(events).toEqual([]);
    start("0");
    expect(events).toHaveLength(65);
    expect(events.at(-1)).toMatchObject({ liveText: "x".repeat(64) });
    text("next", "new");
    start("31");
    expect(events.at(-1)).toMatchObject({ agentId: "31", liveText: "first" });
    start("32");
    expect(events.at(-1)).toMatchObject({ type: "subagent.started", agentId: "32" });
    start("next");
    expect(events.at(-1)).toMatchObject({ agentId: "next", liveText: "new" });
  });

  it("bounds pending text across oversized early deltas and tool boundaries while preserving split redaction", () => {
    const { events, start, finish, delta, text } = observe();
    const oversizedSecret = "prefix.sk-" + "a".repeat(32) + ".tail " + "x".repeat(40_000);
    text("early", "password=");
    text("early", oversizedSecret);
    text("early", "ignored-after-overflow");
    delta("early", { kind: "tool_started", callId: "t1", title: "read", rawInput: {} });
    text("early", "y".repeat(40_000));
    delta("early", { kind: "tool_completed", callId: "t1", title: "read", ok: true, rawOutput: null });
    text("early", "dropped-past-pending-budget");
    start("early");
    text("early", "live-after-start");
    finish("early");

    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("prefix.");
    expect(serialized).not.toContain("sk-aa");
    expect(serialized).not.toContain("ignored-after-overflow");
    expect(serialized).not.toContain("dropped-past-pending-budget");
    expect(serialized).toContain("redacted");
    expect(events.at(-1)).toEqual({ type: "subagent.completed", agentId: "early", status: "done", output: "live-after-start" });
  });

  it("bounds live text and keeps settled IDs within the per-turn cap", () => {
    const { events, start, finish, text, settle } = observe();
    start("0");
    text("0", "x".repeat(100_000));
    text("0", "overflow");
    expect(events.at(-1)).toMatchObject({ liveText: "x".repeat(16_384) });
    finish("0");
    for (let i = 1; i <= 130; i++) start(String(i));
    start("0");
    text("128", "overflow");
    settle();
    expect(events.filter((event) => event.type === "subagent.started")).toHaveLength(128);
    expect(events.filter((event) => event.type === "subagent.completed")).toHaveLength(128);
    expect(events.some((event) => event.agentId === "128")).toBe(false);
  });
});
