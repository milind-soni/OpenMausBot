import { describe, expect, it } from "vitest";
import { addHeldSecretScrubber, addHeldWordScrubber, HELD_SECRET_MASK } from "../../shared/redact.ts";
import { agy16, type AgyUpdate, CHILD_A, CHILD_B, CHILD_C, expectSubagentOutcomes, isFixtureChildCall } from "../testing/antigravity-subagents.ts";
import type { AcpTurnObserverEvent } from "./acp/turn-observer.ts";
import {
  antigravityChildToolSessionId,
  antigravitySubagentLaunches,
  classifyAntigravitySubagentToolCall,
  createAntigravitySubagentTracker,
  extractAntigravityChildSessionBindings,
  formatAntigravitySwarmToolPresentation,
  identifyAntigravitySwarmToolCall,
  isAntigravityForwardedChildToolUpdate,
  splitAntigravityChildToolCallId,
} from "./antigravity-subagents.ts";

const ROOT_SESSION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const GRANDCHILD = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";

describe("antigravity forwarded child call matching", () => {
  it("matches valid child UUID prefixes distinct from the root session and handles nested grandchildren", () => {
    expect(splitAntigravityChildToolCallId(`${CHILD_A}:call-1`, ROOT_SESSION)).toEqual({
      childSessionId: CHILD_A,
      childToolCallId: "call-1",
    });
    expect(splitAntigravityChildToolCallId(`${CHILD_A}:${GRANDCHILD}:gc-1`, ROOT_SESSION)).toEqual({
      childSessionId: CHILD_A,
      childToolCallId: `${GRANDCHILD}:gc-1`,
    });
    expect(antigravityChildToolSessionId(`${CHILD_A}:call-1`, ROOT_SESSION)).toBe(CHILD_A);

    // Same UUID as root session (case-insensitive) is a root planner step, not a child.
    expect(splitAntigravityChildToolCallId(`${ROOT_SESSION.toUpperCase()}:12`, ROOT_SESSION)).toBeUndefined();
    expect(splitAntigravityChildToolCallId("not-a-uuid:call-1", ROOT_SESSION)).toBeUndefined();
    expect(splitAntigravityChildToolCallId(`${CHILD_A}:`, ROOT_SESSION)).toBeUndefined();
    expect(splitAntigravityChildToolCallId(`${CHILD_A}:   `, ROOT_SESSION)).toBeUndefined();
    expect(splitAntigravityChildToolCallId("plain-id", ROOT_SESSION)).toBeUndefined();
  });

  it("matches only tool_call, tool_call_update, and tool_call_content_chunk", () => {
    for (const sessionUpdate of ["tool_call", "tool_call_update", "tool_call_content_chunk"]) {
      expect(isAntigravityForwardedChildToolUpdate({ sessionUpdate, toolCallId: `${CHILD_A}:c1` }, ROOT_SESSION)).toBe(true);
    }
    expect(isAntigravityForwardedChildToolUpdate({ sessionUpdate: "agent_message_chunk", toolCallId: `${CHILD_A}:c1` }, ROOT_SESSION)).toBe(false);
    expect(isAntigravityForwardedChildToolUpdate({ sessionUpdate: "tool_call", toolCallId: `${ROOT_SESSION}:1` }, ROOT_SESSION)).toBe(false);
  });
});

describe("antigravity subagent and swarm classification", () => {
  it.each([
    "Running start_subagent",
    "Run start_subagent?",
    "Running invoke_subagent",
    "Run invoke_subagent?",
    "Run invoke_subagent",
  ])("classifies %s as native subagent unless MCP or non-other kind", (title) => {
    expect(classifyAntigravitySubagentToolCall({ title, kind: "other" })).toBe("subagent");
    expect(classifyAntigravitySubagentToolCall({ title })).toBe("subagent");
    expect(classifyAntigravitySubagentToolCall({ title, kind: "read" })).toBeUndefined();
    expect(classifyAntigravitySubagentToolCall({ title, kind: "other", _meta: { is_mcp_tool_call: true } })).toBe("mcp");
  });

  it("classifies native swarm add via metadata or legacy title and excludes MCP and non-add actions", () => {
    expect(classifyAntigravitySubagentToolCall({
      kind: "other",
      title: "Custom",
      _meta: { antigravity: { swarm: { tool: "swarm", action: "ADD" } } },
    })).toBe("subagent");
    expect(classifyAntigravitySubagentToolCall({
      kind: "other",
      title: "Run swarm?",
      rawInput: { action: "add", name: "alpha" },
    })).toBe("subagent");
    expect(classifyAntigravitySubagentToolCall({
      kind: "other",
      title: "Running swarm",
      rawInput: { action: "status" },
    })).toBeUndefined();
    expect(classifyAntigravitySubagentToolCall({
      kind: "other",
      title: "Running swarm",
      _meta: { is_mcp_tool_call: true },
      rawInput: { action: "add", name: "alpha" },
    })).toBe("mcp");
    expect(identifyAntigravitySwarmToolCall({ kind: "think", title: "Running swarm_wait" })).toEqual({
      tool: "swarm_wait",
      mcp: false,
    });
    expect(identifyAntigravitySwarmToolCall({ kind: "read", title: "Run read_board" })).toEqual({
      tool: "read_board",
      mcp: false,
    });
  });

  it("expands invoke_subagent flat, legacy batch, and swarm add inputs (capping swarm at 64)", () => {
    expect(antigravitySubagentLaunches({ TypeName: "research", Role: "Codebase Researcher", Prompt: "Find callers", Model: "flash" })).toEqual([
      { role: "Codebase Researcher", prompt: "Find callers", subagentType: "research", model: "flash" },
    ]);

    expect(antigravitySubagentLaunches({
      Subagents: [
        { Role: "A", Prompt: "Do A" },
        { Role: "B", Prompt: "Do B", TypeName: "self" },
      ],
    })).toEqual([
      { role: "A", prompt: "Do A" },
      { role: "B", prompt: "Do B", subagentType: "self" },
    ]);

    expect(antigravitySubagentLaunches({ action: "add", name: "@alpha", role: "verifier", brief: "Verify build" })).toEqual([
      { role: "@alpha (verifier)", prompt: "Verify build", subagentType: "swarm", handle: "alpha" },
    ]);

    expect(antigravitySubagentLaunches({ action: "add", name: "worker", brief: "Shared brief", tasks: ["Slice 1", "Slice 2"] })).toEqual([
      { role: "@worker-1", prompt: "Shared brief\n\nSlice 1", subagentType: "swarm", handle: "worker-1" },
      { role: "@worker-2", prompt: "Shared brief\n\nSlice 2", subagentType: "swarm", handle: "worker-2" },
    ]);

    // Action supplied from _meta when omitted from rawInput.
    expect(antigravitySubagentLaunches({ name: "solo", brief: "Run check" }, "add")).toEqual([
      { role: "@solo", prompt: "Run check", subagentType: "swarm", handle: "solo" },
    ]);

    // Untrusted huge n and huge legacy Subagents batch are capped at 64.
    const capped = antigravitySubagentLaunches({ action: "add", name: "fan", n: 500, brief: "Work" });
    expect(capped).toHaveLength(64);
    expect(capped?.[0]?.role).toBe("@fan-1");
    expect(capped?.[63]?.role).toBe("@fan-64");

    const legacyBatch = antigravitySubagentLaunches({
      Subagents: Array.from({ length: 80 }, (_, index) => ({ Role: `R${index + 1}`, Prompt: `P${index + 1}` })),
    });
    expect(legacyBatch).toHaveLength(64);
    expect(legacyBatch?.[0]?.role).toBe("R1");
    expect(legacyBatch?.[63]?.role).toBe("R64");
  });

  it("formats readable parent titles for swarm board, wait, status, and worker actions", () => {
    expect(formatAntigravitySwarmToolPresentation("swarm", "add", { name: "@alpha" })).toEqual({ kind: "other", title: "Add swarm worker @alpha" });
    expect(formatAntigravitySwarmToolPresentation("swarm", "add", { name: "w", n: 3 })).toEqual({ kind: "other", title: "Add 3 swarm workers (@w-1..3)" });
    expect(formatAntigravitySwarmToolPresentation("swarm", "add", { name: "w", n: 999 })).toEqual({ kind: "other", title: "Add 64 swarm workers (@w-1..64)" });
    expect(formatAntigravitySwarmToolPresentation("swarm", "kill", { name: "@alpha" })).toEqual({ kind: "other", title: "Stop swarm worker @alpha" });
    expect(formatAntigravitySwarmToolPresentation("swarm", "status", {})).toEqual({ kind: "other", title: "Check swarm status" });
    expect(formatAntigravitySwarmToolPresentation("swarm", "models", {})).toEqual({ kind: "other", title: "List swarm models" });
    expect(formatAntigravitySwarmToolPresentation("swarm", "model", { name: "alpha", model: "pro" })).toEqual({ kind: "other", title: "Switch @alpha model to pro" });
    expect(formatAntigravitySwarmToolPresentation("swarm", "title", { title: "Release" })).toEqual({ kind: "other", title: 'Set swarm title "Release"' });
    expect(formatAntigravitySwarmToolPresentation("swarm", "channel", { op: "create", channel: "#qa" })).toEqual({ kind: "other", title: "Swarm channel create #qa" });
    expect(formatAntigravitySwarmToolPresentation("swarm", "join", { swarm: "s1" })).toEqual({ kind: "other", title: "Join swarm s1" });
    expect(formatAntigravitySwarmToolPresentation("post_message", undefined, { channel: "#ops" })).toEqual({ kind: "other", title: "Post to #ops" });
    expect(formatAntigravitySwarmToolPresentation("post_message", undefined, { channel: "main" })).toEqual({ kind: "other", title: "Post to swarm board" });
    expect(formatAntigravitySwarmToolPresentation("read_board", undefined, { status: true })).toEqual({ kind: "other", title: "Read swarm status" });
    expect(formatAntigravitySwarmToolPresentation("read_board", undefined, { channel: "#ops" })).toEqual({ kind: "other", title: "Read #ops" });
    expect(formatAntigravitySwarmToolPresentation("read_board", undefined, { channel: "*" })).toEqual({ kind: "other", title: "Read swarm board" });
    expect(formatAntigravitySwarmToolPresentation("swarm_wait", undefined, {})).toEqual({ kind: "think", title: "Wait for swarm board" });

    // Redacts secrets in swarm tool inputs before slicing to MAX_TITLE_CHARS.
    const secret = "ghp_1234567890abcdefghijklmnopqrstuvwxyz1234";
    const padded = `${"x".repeat(210)} ${secret}`;
    const formatted = formatAntigravitySwarmToolPresentation("swarm", "title", { title: padded });
    expect(formatted.title).not.toContain("ghp_1234567890");
    expect(formatted.title.length).toBeLessThanOrEqual(240);
  });

  it("extracts child session bindings from objects, worker lists, JSON strings, and labeled text", () => {
    expect(extractAntigravityChildSessionBindings({ conversation_id: CHILD_A, name: "@alpha", model: "pro" })).toEqual([
      { conversationId: CHILD_A, name: "alpha", model: "pro" },
    ]);
    expect(extractAntigravityChildSessionBindings(`Launched subagent conversationId: ${CHILD_B}`)).toEqual([
      { conversationId: CHILD_B },
    ]);
    expect(extractAntigravityChildSessionBindings(JSON.stringify({ workers: [{ conversation_id: CHILD_A, name: "w1" }, { conversation_id: CHILD_B, name: "w2" }] }))).toEqual([
      { conversationId: CHILD_A, name: "w1" },
      { conversationId: CHILD_B, name: "w2" },
    ]);
  });

  it("caps recursion depth on deeply nested rawOutput and content without overflowing the stack", () => {
    let deepWorkers: Record<string, unknown> = { conversation_id: CHILD_B };
    for (let i = 0; i < 10_000; i += 1) deepWorkers = { workers: [deepWorkers] };
    deepWorkers.conversation_id = CHILD_A;
    expect(extractAntigravityChildSessionBindings(deepWorkers)).toEqual([{ conversationId: CHILD_A }]);

    let deepArray: unknown = CHILD_B;
    for (let i = 0; i < 10_000; i += 1) deepArray = [deepArray];
    expect(extractAntigravityChildSessionBindings(deepArray)).toEqual([]);

    let deepContent: Record<string, unknown> = { text: `conversationId: ${CHILD_B}` };
    for (let i = 0; i < 10_000; i += 1) deepContent = { content: deepContent };
    expect(extractAntigravityChildSessionBindings(undefined, deepContent)).toEqual([]);

    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-deep-chunk",
      kind: "other",
      title: "Run invoke_subagent",
      status: "completed",
      rawInput: { Role: "Deep", Prompt: "Deep chunk" },
      rawOutput: { conversationId: CHILD_A },
    }, meta);
    expect(() =>
      observer.onUpdate!({
        sessionUpdate: "tool_call_content_chunk",
        toolCallId: `${CHILD_A}:deep-chunk`,
        content: deepContent,
      }, meta),
    ).not.toThrow();
  });
});

function trackAgyTurn() {
  const events: AcpTurnObserverEvent[] = [];
  const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
  const send = (...frames: AgyUpdate[]) => {
    for (const rawParams of frames) {
      const { update } = rawParams;
      const parent = observer.onUpdate!(update, { sessionId: ROOT_SESSION, rawParams });
      if (isFixtureChildCall(update.toolCallId)) expect(parent, update.toolCallId).toBeNull();
      else expect(parent).toMatchObject({ toolCallId: update.toolCallId });
    }
  };
  function settle(expected: Record<string, "done" | "failed">, stopReason: "cancelled" | "error" | null = null) {
    const outcome = { ok: stopReason !== "error", stopReason };
    observer.onSettle!(outcome);
    return expectSubagentOutcomes([...events, { type: "turn.completed", ...outcome }], expected);
  }
  return { events, send, settle };
}

describe("agy 1.5.19 subagent envelopes", () => {
  const wrapped = (text: string) => ({ type: "content", content: { type: "text", text } });

  it.each(["Running start_subagent", "Run start_subagent?"])("binds an interleaved batch from %s by conversation_ids", (title) => {
    const { events, send, settle } = trackAgyTurn();
    send(
      { update: {
        sessionUpdate: "tool_call", toolCallId: "batch", title, kind: "other", status: "in_progress",
        rawInput: { Subagents: [
          { Role: "Reader", Prompt: "Read the source", TypeName: "research" },
          { Role: "Tester", Prompt: "Run tests", TypeName: "verify" },
        ] },
      } },
      { update: { sessionUpdate: "tool_call_update", toolCallId: "batch", status: "completed", rawOutput: { conversation_ids: [CHILD_A, CHILD_B] } } },
      { update: { sessionUpdate: "tool_call", toolCallId: `${CHILD_B}:test`, title: "Test", status: "in_progress" } },
      { update: { sessionUpdate: "tool_call", toolCallId: `${CHILD_A}:read`, title: "Read", status: "in_progress" } },
      { update: { sessionUpdate: "tool_call_update", toolCallId: `${CHILD_B}:test`, status: "completed" } },
      { update: { sessionUpdate: "tool_call_update", toolCallId: `${CHILD_A}:read`, status: "completed" } },
    );
    expect(events.filter((event) => event.type === "subagent.completed")).toHaveLength(0);
    expect(settle({ "batch#1": "done", "batch#2": "done" })).toMatchObject([
      { agentId: "batch#1", description: "Reader", subagentType: "research", entries: [{ itemId: "read", name: "Read", ok: true }] },
      { agentId: "batch#2", description: "Tester", subagentType: "verify", entries: [{ itemId: "test", name: "Test", ok: true }] },
    ]);
  });

  it("binds labeled conversation IDs and streams text from wrapped content without rawOutput", () => {
    const { events, send, settle } = trackAgyTurn();
    for (const role of ["alpha", "beta"]) {
      send({ update: {
        sessionUpdate: "tool_call", toolCallId: role, title: "Running start_subagent", status: "in_progress",
        rawInput: { Subagents: [{ Role: role, Prompt: "Check the files", TypeName: "research" }] },
      } });
    }
    send(
      { update: { sessionUpdate: "tool_call_content_chunk", toolCallId: `${CHILD_B}:scan`, content: wrapped("scanning beta") } },
      { update: { sessionUpdate: "tool_call_content_chunk", toolCallId: `${CHILD_A}:scan`, content: wrapped("scanning alpha") } },
      { update: { sessionUpdate: "tool_call_update", toolCallId: "alpha", status: "completed", content: [wrapped(`conversation_id: ${CHILD_A}`)] } },
      { update: { sessionUpdate: "tool_call_update", toolCallId: "beta", status: "completed", content: [wrapped(`conversation_id: ${CHILD_B}`)] } },
    );
    expect(events.filter((event) => event.type === "subagent.updated")).toMatchObject([
      { agentId: "alpha", liveText: "scanning alpha" },
      { agentId: "beta", liveText: "scanning beta" },
    ]);
    settle({ alpha: "done", beta: "done" });
  });

  it("binds workers by name from JSON content and settles only the killed worker early", () => {
    const { events, send, settle } = trackAgyTurn();
    const workers = [
      { name: "worker-3", conversation_id: CHILD_C },
      { name: "worker-1", conversation_id: CHILD_A },
      { name: "worker-2", conversation_id: CHILD_B },
    ];
    send(
      { update: {
        sessionUpdate: "tool_call", toolCallId: "add", title: "Running swarm", status: "in_progress",
        rawInput: { action: "add", name: "worker", n: 3, brief: "Inspect the changes" },
      } },
      { update: { sessionUpdate: "tool_call_update", toolCallId: "add", status: "completed", content: [wrapped(JSON.stringify({ workers }))] } },
      { update: { sessionUpdate: "tool_call", toolCallId: `${CHILD_C}:check`, title: "Check", status: "completed" } },
      { update: { sessionUpdate: "tool_call", toolCallId: "kill", title: "Running swarm", status: "completed", rawInput: { action: "kill", name: "worker-2" } } },
      { update: { sessionUpdate: "tool_call", toolCallId: `${CHILD_B}:late`, title: "Late", status: "completed" } },
    );
    expect(events.filter((event) => event.type === "subagent.completed")).toMatchObject([{ agentId: "add#2", status: "done" }]);
    expect(settle({ "add#1": "done", "add#2": "done", "add#3": "done" })).toMatchObject([
      { description: "@worker-1", entries: [] },
      { description: "@worker-2", entries: [] },
      { description: "@worker-3", entries: [{ itemId: "check", ok: true }] },
    ]);
  });
});

describe("agy 1.6.x subagent envelopes", () => {
  it.each([null, "cancelled", "error"] as const)("routes three early children and preserves prior completions on settle (%s)", (stopReason) => {
    const { events, send, settle } = trackAgyTurn();
    send(...agy16.pending);
    expect(events).toEqual([]);
    send(...agy16.inputs, ...agy16.children);
    expect(events).toMatchObject([
      { type: "subagent.started", agentId: "invoke-a", description: "Alpha", model: "flash", subagentType: "research" },
      { type: "subagent.started", agentId: "invoke-b", description: "Beta", model: "pro", subagentType: "research" },
      { type: "subagent.started", agentId: "invoke-c", description: "Gamma", model: "flash", subagentType: "research" },
    ]);
    send({ update: {
      sessionUpdate: "tool_call_update", toolCallId: "invoke-b", status: "failed",
      rawOutput: { conversationId: CHILD_B, error: "Worker stopped" },
    } });
    expect(events.at(-1)).toMatchObject({ type: "subagent.completed", agentId: "invoke-b", status: "failed" });
    send(agy16.bindings[2]!, agy16.bindings[0]!);
    expect(events.filter((event) => event.type === "subagent.updated")).toMatchObject([
      { agentId: "invoke-b", entries: [{ itemId: "read-Beta" }] },
      { agentId: "invoke-c", entries: [{ itemId: "read-Gamma" }] },
      { agentId: "invoke-a", entries: [{ itemId: "read-Alpha" }] },
    ]);
    send(
      { _meta: { antigravity: { swarm: { tool: "swarm", action: "add" } } },
        update: { sessionUpdate: "tool_call", toolCallId: "workers", status: "completed", rawInput: { name: "review", n: 2, brief: "Review" } } },
      { _meta: { antigravity: { swarm: { tool: "swarm", action: "kill" } } },
        update: { sessionUpdate: "tool_call", toolCallId: "stop", status: "completed", rawInput: { name: "review-1" } } },
    );
    expect(events.filter((event) => event.type === "subagent.completed")).toMatchObject([
      { agentId: "invoke-b", status: "failed" },
      { agentId: "workers#1", status: "done" },
    ]);
    const survivor = stopReason === null ? "done" : "failed";
    settle({ "invoke-a": survivor, "invoke-b": "failed", "invoke-c": survivor, "workers#1": "done", "workers#2": survivor }, stopReason);
  });
});

describe("createAntigravitySubagentTracker", () => {
  it("tracks invoke_subagent through launch completion, routes and suppresses forwarded child updates, and completes cleanly on turn settle", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    // 1. Launch starts
    const launch = observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-1",
      kind: "other",
      title: "Running invoke_subagent",
      status: "in_progress",
      rawInput: { TypeName: "research", Role: "Codebase Researcher", Prompt: "Inspect auth token=sk-live-secret-1234", Model: "flash" },
    }, meta);
    expect(launch).not.toBeNull();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "subagent.started",
      agentId: "inv-1",
      parentItemId: "inv-1",
      description: "Codebase Researcher",
      subagentType: "research",
      model: "flash",
    });
    expect(JSON.stringify(events[0])).not.toContain("sk-live-secret-1234");

    // 2. Launch call completes immediately while child continues running -> must NOT emit subagent.completed yet
    const launchDone = observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "inv-1",
      status: "completed",
      rawOutput: { conversationId: CHILD_A },
    }, meta);
    expect(launchDone).not.toBeNull();
    expect(events.some((event) => event.type === "subagent.completed")).toBe(false);

    // 3. Forwarded child tool_call -> routed via subagent.updated and suppressed from parent feed
    const childStart = observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: `${CHILD_A}:tc-1`,
      kind: "read",
      title: "Read server/index.ts",
      status: "in_progress",
      rawInput: { path: "server/index.ts" },
    }, meta);
    expect(childStart).toBeNull();
    expect(events.at(-1)).toMatchObject({
      type: "subagent.updated",
      agentId: "inv-1",
      entries: [{ kind: "tool", itemId: "tc-1", name: "Read server/index.ts" }],
    });

    // 4. Forwarded child content chunk -> updates liveText and is suppressed
    const childChunk = observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:tc-1`,
      content: { type: "text", text: "scanning lines..." },
    }, meta);
    expect(childChunk).toBeNull();
    expect(events.at(-1)).toEqual({
      type: "subagent.updated",
      agentId: "inv-1",
      liveText: "scanning lines...",
    });

    // 5. Forwarded child tool_call_update -> merges output & ok, clears liveText, suppressed
    const childEnd = observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: `${CHILD_A}:tc-1`,
      status: "completed",
      rawOutput: { lines: 42 },
    }, meta);
    expect(childEnd).toBeNull();
    expect(events.at(-1)).toMatchObject({
      type: "subagent.updated",
      agentId: "inv-1",
      entries: [{ kind: "tool", itemId: "tc-1", name: "Read server/index.ts", ok: true }],
      liveText: "",
    });

    // 6. Nested grandchild tool call -> routes into CHILD_A with grandchild suffix and suppressed
    const grandchild = observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: `${CHILD_A}:${GRANDCHILD}:gc-1`,
      kind: "search",
      title: "Search symbols",
      status: "completed",
    }, meta);
    expect(grandchild).toBeNull();
    expect(events.at(-1)).toMatchObject({
      type: "subagent.updated",
      agentId: "inv-1",
      entries: [{ kind: "tool", itemId: `${GRANDCHILD}:gc-1`, name: "Search symbols", ok: true }],
    });

    // 7. Turn settles cleanly -> emits subagent.completed done
    observer.onSettle!({ ok: true, stopReason: null });
    expect(events.at(-1)).toEqual({
      type: "subagent.completed",
      agentId: "inv-1",
      status: "done",
    });
  });

  it("buffers forwarded updates arriving before rawOutput binds parallel launches and flushes to the exact subagent", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-a",
      kind: "other",
      title: "Run invoke_subagent",
      status: "in_progress",
      rawInput: { Role: "Alpha", Prompt: "Check A" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-b",
      kind: "other",
      title: "Run invoke_subagent",
      status: "in_progress",
      rawInput: { Role: "Beta", Prompt: "Check B" },
    }, meta);

    // Child B starts streaming BEFORE either launch call returns rawOutput.
    expect(observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: `${CHILD_B}:early-1`,
      title: "Early B tool",
      status: "completed",
    }, meta)).toBeNull();
    expect(events.filter((event) => event.type === "subagent.updated")).toHaveLength(0);

    // inv-b returns CHILD_B -> buffered update flushes directly to inv-b!
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "inv-b",
      status: "completed",
      rawOutput: { conversation_id: CHILD_B },
    }, meta);
    expect(events.filter((event) => event.type === "subagent.updated")).toEqual([
      {
        type: "subagent.updated",
        agentId: "inv-b",
        entries: [{ kind: "tool", itemId: "early-1", name: "Early B tool", ok: true }],
      },
    ]);
  });

  it("fails immediately on failed launch and marks running children failed when turn errors or is cancelled", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-fail",
      kind: "other",
      title: "Running invoke_subagent",
      status: "in_progress",
      rawInput: { Role: "Failing", Prompt: "Boom" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "inv-fail",
      status: "failed",
      rawOutput: "Agent type not found",
    }, meta);
    expect(events.at(-1)).toEqual({
      type: "subagent.completed",
      agentId: "inv-fail",
      status: "failed",
      output: "Agent type not found",
    });

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-cancel",
      kind: "other",
      title: "Running invoke_subagent",
      status: "completed",
      rawInput: { Role: "Running", Prompt: "Wait" },
    }, meta);
    observer.onSettle!({ ok: true, stopReason: "cancelled" });
    expect(events.at(-1)).toEqual({
      type: "subagent.completed",
      agentId: "inv-cancel",
      status: "failed",
    });
  });

  it("defers subagent.started when initial pending launch lacks rawInput, and suppresses unmatched forwarded updates", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    // Unmatched forwarded update with zero active launches is suppressed.
    expect(observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: `${CHILD_A}:stray`,
      title: "Stray child call",
    }, meta)).toBeNull();
    expect(events).toHaveLength(0);

    // Pending launch without rawInput yet.
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-late",
      kind: "other",
      title: "Run invoke_subagent?",
      status: "pending",
    }, meta);
    expect(events).toHaveLength(0);

    // Follow-up update supplies rawInput without repeating title.
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "inv-late",
      status: "completed",
      rawInput: { Role: "Late Role", Prompt: "Late prompt" },
    }, meta);
    expect(events).toEqual([
      {
        type: "subagent.started",
        agentId: "inv-late",
        parentItemId: "inv-late",
        description: "Late Role",
        prompt: "Late prompt",
      },
    ]);
  });

  it("integrates with createSubagentMessages so done records survive turn.completed with merged entries", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "swarm-1",
      kind: "other",
      title: "Running swarm",
      status: "in_progress",
      rawInput: { action: "add", name: "alpha", brief: "Inspect module" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "swarm-1",
      status: "completed",
      rawOutput: { conversation_id: CHILD_A, name: "alpha", model: "gemini-4-neon-high" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: `${CHILD_A}:read-1`,
      title: "Read file",
      rawInput: { path: "server/index.ts" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: `${CHILD_A}:read-1`,
      status: "completed",
      rawOutput: { lines: 10 },
    }, meta);

    observer.onSettle!({ ok: true, stopReason: null });
    const records = expectSubagentOutcomes([...events, { type: "turn.completed", ok: true, stopReason: null }], { "swarm-1": "done" });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      agentId: "swarm-1",
      parentItemId: "swarm-1",
      description: "@alpha",
      subagentType: "swarm",
      model: "gemini-4-neon-high",
      status: "done",
      entries: [
        {
          kind: "tool",
          itemId: "read-1",
          name: "Read file",
          input: JSON.stringify({ path: "server/index.ts" }, null, 2),
          output: JSON.stringify({ lines: 10 }, null, 2),
          ok: true,
        },
      ],
    });
  });

  it("preserves custom non-fallback swarm titles when follow-up updates omit title or send empty title", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    const started = observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "swarm-custom",
      kind: "other",
      title: "Custom Swarm Launch Title",
      status: "in_progress",
      _meta: { antigravity: { swarm: { tool: "swarm", action: "add" } } },
      rawInput: { action: "add", name: "alpha", brief: "Audit" },
    }, meta);
    expect(started?.title).toBe("Custom Swarm Launch Title");

    const updatedOmitted = observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "swarm-custom",
      status: "in_progress",
    }, meta);
    expect(updatedOmitted?.title).toBeUndefined();

    const updatedEmpty = observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "swarm-custom",
      title: "   ",
      status: "completed",
    }, meta);
    expect(updatedEmpty?.title).toBe("   ");
    expect(events.filter((event) => event.type === "subagent.started")).toHaveLength(1);
  });

  it("excludes root sessionId from bindLaunchOutput so only real child session IDs bind", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "swarm-root-filter",
      kind: "other",
      title: "Running swarm",
      status: "in_progress",
      rawInput: { action: "add", name: "alpha", brief: "Work" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "swarm-root-filter",
      status: "completed",
      rawOutput: {
        sessionId: ROOT_SESSION,
        workers: [{ conversation_id: CHILD_A, name: "alpha" }],
      },
    }, meta);

    // Forwarded child update for CHILD_A must route to swarm-root-filter (not fail due to ROOT_SESSION binding).
    expect(observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: `${CHILD_A}:step-1`,
      title: "Check files",
      status: "completed",
    }, meta)).toBeNull();
    expect(events.some((event) =>
      event.type === "subagent.updated"
      && event.agentId === "swarm-root-filter"
      && event.entries?.some((entry) => entry.kind === "tool" && entry.itemId === "step-1"),
    )).toBe(true);
  });

  it("preserves envelope rawParams._meta and ignores empty follow-up titles when merging parent calls", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);

    // Envelope-level is_mcp_tool_call on tool_call must stay remembered on follow-up tool_call_update without _meta.
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "mcp-env-1",
      kind: "other",
      title: "Running invoke_subagent",
      status: "pending",
    }, { sessionId: ROOT_SESSION, rawParams: { _meta: { is_mcp_tool_call: true } } });
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "mcp-env-1",
      status: "completed",
      rawInput: { Role: "MCP", Prompt: "Not native" },
    }, { sessionId: ROOT_SESSION });
    expect(events).toHaveLength(0);

    // Empty string update.title must not clobber Running invoke_subagent on failure/completion.
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-empty-title",
      kind: "other",
      title: "Running invoke_subagent",
      status: "in_progress",
      rawInput: { Role: "Worker", Prompt: "Run check" },
    }, { sessionId: ROOT_SESSION });
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "inv-empty-title",
      title: "",
      status: "failed",
      rawOutput: {},
      content: [{ type: "content", content: { type: "text", text: "Launch denied by policy" } }],
    }, { sessionId: ROOT_SESSION });
    expect(events.at(-1)).toMatchObject({
      type: "subagent.completed",
      agentId: "inv-empty-title",
      status: "failed",
    });
    expect(JSON.stringify(events.at(-1))).toContain("Launch denied by policy");
  });

  it("redacts secrets split across consecutive child liveText chunks and falls back to content when rawOutput is empty", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-chunks",
      kind: "other",
      title: "Running invoke_subagent",
      status: "completed",
      rawInput: { Role: "Chunker", Prompt: "Stream output" },
      rawOutput: { conversationId: CHILD_A },
    }, meta);

    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:c1`,
      content: { type: "text", text: "token=ghp_1234567890" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:c1`,
      content: { type: "text", text: "abcdefghijklmnopqrstuvwxyz1234" },
    }, meta);
    const liveEvent = events.at(-1);
    expect(liveEvent).toMatchObject({ type: "subagent.updated", agentId: "inv-chunks" });
    expect(JSON.stringify(liveEvent)).not.toContain("ghp_1234567890");
    expect(JSON.stringify(liveEvent)).not.toContain("abcdefghijklmnopqrstuvwxyz1234");

    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: `${CHILD_A}:c1`,
      status: "completed",
      rawOutput: "",
      content: [{ type: "text", text: "fallback child output" }],
    }, meta);
    expect(events.at(-1)).toMatchObject({
      type: "subagent.updated",
      agentId: "inv-chunks",
      liveText: "",
    });
    expect(JSON.stringify(events.at(-1))).toContain("fallback child output");

    // 3-chunk bare key streaming must never leak prefix or suffix fragments across chunk boundaries.
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:c2`,
      content: { type: "text", text: "key: ghp_" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:c2`,
      content: { type: "text", text: "1234567890abcdefghij" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:c2`,
      content: { type: "text", text: "klmnopqrstuvwxyz1234" },
    }, meta);
    const bareKeyChunk2 = events.at(-2);
    const bareKeyChunk3 = events.at(-1);
    expect(bareKeyChunk2).toMatchObject({ type: "subagent.updated", agentId: "inv-chunks" });
    expect(bareKeyChunk3).toMatchObject({ type: "subagent.updated", agentId: "inv-chunks" });
    expect(JSON.stringify(bareKeyChunk2)).not.toContain("1234567890abcdefghij");
    expect(JSON.stringify(bareKeyChunk2)).toContain("«redacted ");
    expect(JSON.stringify(bareKeyChunk3)).not.toContain("1234567890abcdefghij");
    expect(JSON.stringify(bareKeyChunk3)).not.toContain("klmnopqrstuvwxyz1234");
    expect(JSON.stringify(bareKeyChunk3)).toContain("«redacted ");
  });

  it("redacts oversized single-chunk PEM/token payloads and consecutive RSA-4096 PEM keys without decapitating earlier headers", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-big-secrets",
      kind: "other",
      title: "Running invoke_subagent",
      status: "completed",
      rawInput: { Role: "BigSecrets", Prompt: "Stream huge secrets" },
      rawOutput: { conversationId: CHILD_A },
    }, meta);

    // (a) Single >8 KB PEM block and >8 KB token assignment (plus continuation chunk).
    const hugePemBody = `${"K".repeat(4_500)}HUGEPEMSECRET${"M".repeat(4_500)}`;
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:huge-pem`,
      content: {
        type: "text",
        text: `-----BEGIN PRIVATE KEY-----\n${hugePemBody}\n-----END PRIVATE KEY-----\npem-done`,
      },
    }, meta);
    const hugePemEvent = events.at(-1);
    expect(hugePemEvent).toMatchObject({ type: "subagent.updated", agentId: "inv-big-secrets" });
    expect(JSON.stringify(hugePemEvent)).not.toContain("HUGEPEMSECRET");
    expect(JSON.stringify(hugePemEvent)).not.toContain("MMMMMM");
    expect(JSON.stringify(hugePemEvent)).toContain("pem-done");

    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: `${CHILD_A}:huge-pem`,
      status: "completed",
    }, meta);

    const hugeTokenBody = `${"A".repeat(4_500)}HUGETOKENSECRET${"B".repeat(4_500)}`;
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:huge-tok`,
      content: { type: "text", text: `token=${hugeTokenBody}` },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:huge-tok`,
      content: { type: "text", text: "TAILTOKENLEAK9999\ntoken-done" },
    }, meta);
    const hugeTokChunk1 = events.at(-2);
    const hugeTokChunk2 = events.at(-1);
    expect(JSON.stringify(hugeTokChunk1)).not.toContain("HUGETOKENSECRET");
    expect(JSON.stringify(hugeTokChunk1)).not.toContain("BBBBBB");
    expect(JSON.stringify(hugeTokChunk2)).not.toContain("HUGETOKENSECRET");
    expect(JSON.stringify(hugeTokChunk2)).not.toContain("TAILTOKENLEAK9999");
    expect(JSON.stringify(hugeTokChunk2)).toContain("token-done");

    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: `${CHILD_A}:huge-tok`,
      status: "completed",
    }, meta);

    // (b) Two RSA-4096-sized PEM keys (~3,200 bytes each) followed by 3,000 chars of trailing log text.
    const key1 = `-----BEGIN PRIVATE KEY-----\n${"Q".repeat(1_500)}KEYONEBODY${"R".repeat(1_600)}\n-----END PRIVATE KEY-----\n`;
    const key2 = `-----BEGIN PRIVATE KEY-----\n${"S".repeat(1_500)}KEYTWOBODY${"T".repeat(1_600)}\n-----END PRIVATE KEY-----\n`;
    const trailingLog = `log:${"x".repeat(2_990)}ENDLOG`;

    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:two-rsa`,
      content: { type: "text", text: key1 },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:two-rsa`,
      content: { type: "text", text: key2 },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:two-rsa`,
      content: { type: "text", text: trailingLog },
    }, meta);

    const twoRsaEvent = events.at(-1);
    expect(twoRsaEvent).toMatchObject({ type: "subagent.updated", agentId: "inv-big-secrets" });
    const serializedTwoRsa = JSON.stringify(twoRsaEvent);
    expect(serializedTwoRsa).not.toContain("KEYONEBODY");
    expect(serializedTwoRsa).not.toContain("RRRRRR");
    expect(serializedTwoRsa).not.toContain("KEYTWOBODY");
    expect(serializedTwoRsa).not.toContain("TTTTTT");
    expect(serializedTwoRsa).toContain("ENDLOG");
  });

  it("keeps >256-char bare JWTs redacted across follow-up newlines and mid-signature/mid-payload splits", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-jwt",
      kind: "other",
      title: "Running invoke_subagent",
      status: "completed",
      rawInput: { Role: "JwtStreamer", Prompt: "Stream JWTs" },
      rawOutput: { conversationId: CHILD_A },
    }, meta);

    // (a) Complete 300+ char JWT in Chunk 1 followed by "\n" in Chunk 2.
    const header = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImtleS0xMjM0NTY3ODkwIn0";
    const payload = `PAYLOADSECRET${"a".repeat(220)}`;
    const sig = `SIGSECRET${"b".repeat(55)}`;
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:jwt-complete`,
      content: { type: "text", text: `jwt: ${header}.${payload}.${sig}` },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:jwt-complete`,
      content: { type: "text", text: "\nnext-line" },
    }, meta);
    for (const ev of [events.at(-2), events.at(-1)]) {
      const text = JSON.stringify(ev);
      expect(text).not.toContain("eyJhbGciOiJSUzI1Ni");
      expect(text).not.toContain("PAYLOADSECRET");
      expect(text).not.toContain("SIGSECRET");
      expect(text).toContain("«redacted ");
    }
    expect(JSON.stringify(events.at(-1))).toContain("next-line");

    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: `${CHILD_A}:jwt-complete`,
      status: "completed",
    }, meta);

    // (b) >256-char JWT split mid-signature across Chunk 1 + Chunk 2 + "\ndone".
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:jwt-split-sig`,
      content: { type: "text", text: `eyJ${"H".repeat(60)}.${"P".repeat(220)}.SIGHEAD12345` },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:jwt-split-sig`,
      content: { type: "text", text: "SIGTAIL67890" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:jwt-split-sig`,
      content: { type: "text", text: "\ndone" },
    }, meta);
    for (const ev of [events.at(-3), events.at(-2), events.at(-1)]) {
      const text = JSON.stringify(ev);
      expect(text).not.toContain("HHHHHHHH");
      expect(text).not.toContain("PPPPPPPP");
      expect(text).not.toContain("SIGHEAD12345");
      expect(text).not.toContain("SIGTAIL67890");
      expect(text).toContain("«redacted ");
    }
    expect(JSON.stringify(events.at(-1))).toContain("done");

    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: `${CHILD_A}:jwt-split-sig`,
      status: "completed",
    }, meta);

    // (c) >256-char JWT split mid-payload before the second dot.
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:jwt-split-payload`,
      content: { type: "text", text: `eyJ${"C".repeat(60)}.${"D".repeat(240)}` },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:jwt-split-payload`,
      content: { type: "text", text: "MOREPAYLOAD.FINALSIG12345\nfinished" },
    }, meta);
    for (const ev of [events.at(-2), events.at(-1)]) {
      const text = JSON.stringify(ev);
      expect(text).not.toContain("CCCCCCCC");
      expect(text).not.toContain("DDDDDDDD");
      expect(text).not.toContain("MOREPAYLOAD");
      expect(text).not.toContain("FINALSIG12345");
      expect(text).toContain("«redacted ");
    }
    expect(JSON.stringify(events.at(-1))).toContain("finished");
  });

  it("handles held-secret length shifts, dot-boundary splits, and literal guillemets in compaction leads", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-edges",
      kind: "other",
      title: "Running invoke_subagent",
      status: "completed",
      rawInput: { Role: "EdgeCases", Prompt: "Test redaction edge cases" },
      rawOutput: { conversationId: CHILD_A },
    }, meta);

    // 1. Held-secret scrubber shrinks a 20-char secret to 6-char HELD_SECRET_MASK before an overlong token.
    const heldSecret = "MY_HELD_SECRET_99999";
    const removeScrubber = addHeldSecretScrubber((text) => text.replaceAll(heldSecret, HELD_SECRET_MASK));
    try {
      observer.onUpdate!({
        sessionUpdate: "tool_call_content_chunk",
        toolCallId: `${CHILD_A}:held-shift`,
        content: { type: "text", text: `${heldSecret} token=${"X".repeat(300)}` },
      }, meta);
      observer.onUpdate!({
        sessionUpdate: "tool_call_content_chunk",
        toolCallId: `${CHILD_A}:held-shift`,
        content: { type: "text", text: "CONTINUATION8888\nheld-done" },
      }, meta);
      for (const ev of [events.at(-2), events.at(-1)]) {
        const text = JSON.stringify(ev);
        expect(text).not.toContain(heldSecret);
        expect(text).not.toContain("XXXXXX");
        expect(text).not.toContain("CONTINUATION8888");
      }
      expect(JSON.stringify(events.at(-1))).toContain("held-done");
    } finally {
      removeScrubber();
    }

    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: `${CHILD_A}:held-shift`,
      status: "completed",
    }, meta);

    // 2. Dot-boundary splits on routable GitLab tokens and key=known-prefix values.
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:dot-glpat`,
      content: { type: "text", text: "glpat-1234567890abcdefghij." },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:dot-glpat`,
      content: { type: "text", text: "routablepart9999 glpat-done" },
    }, meta);
    expect(JSON.stringify(events.at(-2))).not.toContain("1234567890abcdefghij");
    expect(JSON.stringify(events.at(-1))).not.toContain("1234567890abcdefghij");
    expect(JSON.stringify(events.at(-1))).not.toContain("routablepart9999");
    expect(JSON.stringify(events.at(-1))).toContain("glpat-done");

    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: `${CHILD_A}:dot-glpat`,
      status: "completed",
    }, meta);

    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:dot-kv`,
      content: { type: "text", text: "token=sk-1234567890abcdef." },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:dot-kv`,
      content: { type: "text", text: "dotcontinuation7777\nkv-done" },
    }, meta);
    expect(JSON.stringify(events.at(-2))).not.toContain("sk-1234567890abcdef");
    expect(JSON.stringify(events.at(-1))).not.toContain("sk-1234567890abcdef");
    expect(JSON.stringify(events.at(-1))).not.toContain("dotcontinuation7777");
    expect(JSON.stringify(events.at(-1))).toContain("kv-done");

    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: `${CHILD_A}:dot-kv`,
      status: "completed",
    }, meta);

    // 3. Literal "»" inside a URL username must not cause sliceRedactedLead to drop the URL scheme.
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:url-guillemet`,
      content: { type: "text", text: `${"z".repeat(600)} https://user»name:secretpass12` },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:url-guillemet`,
      content: { type: "text", text: "moresecret34@example.com/path" },
    }, meta);
    for (const ev of [events.at(-2), events.at(-1)]) {
      const text = JSON.stringify(ev);
      expect(text).not.toContain("secretpass12");
      expect(text).not.toContain("moresecret34");
    }
    expect(JSON.stringify(events.at(-1))).toContain("@example.com/path");
  });

  it("defers heuristic binding while a sibling launch is still in progress so explicit bindings never mis-route", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-a",
      kind: "other",
      title: "Run invoke_subagent",
      status: "in_progress",
      rawInput: { Role: "Alpha", Prompt: "Work A" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-b",
      kind: "other",
      title: "Run invoke_subagent",
      status: "in_progress",
      rawInput: { Role: "Beta", Prompt: "Work B" },
    }, meta);

    // inv-a completes without conversationId while inv-b is still in_progress.
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "inv-a",
      status: "completed",
    }, meta);

    // CHILD_B streams forwarded updates before inv-b completes -> must queue, NOT bind to inv-a.
    expect(observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: `${CHILD_B}:b-step`,
      title: "Beta step",
      status: "completed",
    }, meta)).toBeNull();
    expect(events.filter((event) => event.type === "subagent.updated")).toHaveLength(0);

    // inv-b completes with explicit CHILD_B -> flushes b-step to inv-b.
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "inv-b",
      status: "completed",
      rawOutput: { conversationId: CHILD_B },
    }, meta);

    // CHILD_A now routes cleanly to inv-a.
    expect(observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: `${CHILD_A}:a-step`,
      title: "Alpha step",
      status: "completed",
    }, meta)).toBeNull();

    const updated = events.filter((event) => event.type === "subagent.updated");
    expect(updated).toEqual([
      {
        type: "subagent.updated",
        agentId: "inv-b",
        entries: [{ kind: "tool", itemId: "b-step", name: "Beta step", ok: true }],
      },
      {
        type: "subagent.updated",
        agentId: "inv-a",
        entries: [{ kind: "tool", itemId: "a-step", name: "Alpha step", ok: true }],
      },
    ]);
  });

  it("queues ambiguous child updates when multiple completed launches lack IDs and flushes cleanly once explicit CHILD_B arrives", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-a",
      kind: "other",
      title: "Run invoke_subagent",
      status: "completed",
      rawInput: { Role: "Alpha", Prompt: "Work A" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-b",
      kind: "other",
      title: "Run invoke_subagent",
      status: "completed",
      rawInput: { Role: "Beta", Prompt: "Work B" },
    }, meta);

    // Both completed without IDs (ambiguous): CHILD_B start and completion must queue, never land on inv-a.
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: `${CHILD_B}:b-first`,
      title: "First",
      status: "in_progress",
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: `${CHILD_B}:b-first`,
      status: "completed",
    }, meta);
    expect(events.filter((event) => event.type === "subagent.updated")).toHaveLength(0);

    // Late explicit update binds CHILD_B to inv-b, flushing b-first to inv-b and leaving inv-a for CHILD_A.
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "inv-b",
      status: "completed",
      rawOutput: { conversationId: CHILD_B },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: `${CHILD_B}:b-second`,
      title: "Second B",
      status: "completed",
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: `${CHILD_A}:a-tool`,
      title: "Alpha tool",
      status: "completed",
    }, meta);

    expect(events.some((event) =>
      event.type === "subagent.updated"
      && event.agentId === "inv-a"
      && event.entries?.some((entry) => entry.kind === "tool" && entry.itemId === "b-first"),
    )).toBe(false);
    expect(events.some((event) =>
      event.type === "subagent.updated"
      && event.agentId === "inv-b"
      && event.entries?.some((entry) => entry.kind === "tool" && entry.itemId === "b-first" && entry.ok === undefined),
    )).toBe(true);
    expect(events.some((event) =>
      event.type === "subagent.updated"
      && event.agentId === "inv-b"
      && event.entries?.some((entry) => entry.kind === "tool" && entry.itemId === "b-first" && entry.ok === true),
    )).toBe(true);
    expect(events.some((event) =>
      event.type === "subagent.updated"
      && event.agentId === "inv-b"
      && event.entries?.some((entry) => entry.kind === "tool" && entry.itemId === "b-second"),
    )).toBe(true);
    expect(events.some((event) =>
      event.type === "subagent.updated"
      && event.agentId === "inv-a"
      && event.entries?.some((entry) => entry.kind === "tool" && entry.itemId === "a-tool"),
    )).toBe(true);
  });

  it("flushes queued CHILD_B cleanly to inv-b when inv-a receives explicit CHILD_A first without ever publishing under inv-a", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-a",
      kind: "other",
      title: "Run invoke_subagent",
      status: "completed",
      rawInput: { Role: "Alpha", Prompt: "Work A" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-b",
      kind: "other",
      title: "Run invoke_subagent",
      status: "completed",
      rawInput: { Role: "Beta", Prompt: "Work B" },
    }, meta);

    // CHILD_B arrives while both launches are unmapped -> stays queued.
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: `${CHILD_B}:b-first`,
      title: "First",
      status: "completed",
    }, meta);
    expect(events.filter((event) => event.type === "subagent.updated")).toHaveLength(0);

    // inv-a receives explicit CHILD_A first -> inv-b is now the sole unmapped agent for the sole queued CHILD_B.
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "inv-a",
      status: "completed",
      rawOutput: { conversationId: CHILD_A },
    }, meta);

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: `${CHILD_A}:a-step`,
      title: "Alpha step",
      status: "completed",
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: `${CHILD_B}:b-step`,
      title: "Beta step",
      status: "completed",
    }, meta);

    // Late explicit CHILD_B for inv-b remains idempotent and keeps both bindings intact.
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "inv-b",
      status: "completed",
      rawOutput: { conversationId: CHILD_B },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: `${CHILD_B}:b-after`,
      title: "Beta after",
      status: "completed",
    }, meta);

    expect(events.some((event) =>
      event.type === "subagent.updated"
      && event.agentId === "inv-a"
      && event.entries?.some((entry) => entry.kind === "tool" && entry.itemId === "b-first"),
    )).toBe(false);
    expect(events.some((event) =>
      event.type === "subagent.updated"
      && event.agentId === "inv-b"
      && event.entries?.some((entry) => entry.kind === "tool" && entry.itemId === "b-first"),
    )).toBe(true);
    expect(events.some((event) =>
      event.type === "subagent.updated"
      && event.agentId === "inv-a"
      && event.entries?.some((entry) => entry.kind === "tool" && entry.itemId === "a-step"),
    )).toBe(true);
    expect(events.some((event) =>
      event.type === "subagent.updated"
      && event.agentId === "inv-b"
      && event.entries?.some((entry) => entry.kind === "tool" && entry.itemId === "b-step"),
    )).toBe(true);
    expect(events.some((event) =>
      event.type === "subagent.updated"
      && event.agentId === "inv-b"
      && event.entries?.some((entry) => entry.kind === "tool" && entry.itemId === "b-after"),
    )).toBe(true);
  });

  it("does not overwrite a handle-matched agent when a subsequent unnamed binding shares its index", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "swarm-idx",
      kind: "other",
      title: "Running swarm",
      status: "in_progress",
      rawInput: { action: "add", name: "worker", tasks: ["T1", "T2"] },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "swarm-idx",
      status: "completed",
      rawOutput: {
        workers: [
          { conversation_id: CHILD_B, name: "worker-2" },
          { conversation_id: CHILD_A },
        ],
      },
    }, meta);

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: `${CHILD_B}:for-w2`,
      title: "W2 step",
      status: "completed",
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: `${CHILD_A}:for-w1`,
      title: "W1 step",
      status: "completed",
    }, meta);

    expect(events.some((event) =>
      event.type === "subagent.updated"
      && event.agentId === "swarm-idx#2"
      && event.entries?.some((entry) => entry.kind === "tool" && entry.itemId === "for-w2"),
    )).toBe(true);
    expect(events.some((event) =>
      event.type === "subagent.updated"
      && event.agentId === "swarm-idx#1"
      && event.entries?.some((entry) => entry.kind === "tool" && entry.itemId === "for-w1"),
    )).toBe(true);
  });

  it("shallow-merges _meta across updates so unrelated follow-up metadata cannot drop is_mcp_tool_call", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "mcp-sticky-1",
      kind: "other",
      title: "Running invoke_subagent",
      status: "pending",
      _meta: { is_mcp_tool_call: true },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "mcp-sticky-1",
      status: "completed",
      _meta: { durationMs: 50 },
      rawInput: { Role: "MCP", Prompt: "Not a native subagent" },
    }, meta);

    expect(events).toHaveLength(0);
  });

  it("binds late rawOutput after completion on legacy-title swarm add even after trimCompletedPayloads strips rawInput", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    const firstOut = observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "swarm-legacy-late",
      kind: "other",
      title: "Running swarm",
      status: "completed",
      rawInput: { action: "add", name: "alpha", brief: "Audit module" },
    }, meta);
    expect(firstOut).toMatchObject({ title: "Add swarm worker @alpha" });

    // Follow-up completed update arrives after rawInput was trimmed, carrying late worker conversation_id.
    const lateOut = observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "swarm-legacy-late",
      status: "completed",
      rawOutput: { workers: [{ conversation_id: CHILD_A, name: "alpha" }] },
    }, meta);
    expect(lateOut).toMatchObject({ title: "Add swarm worker @alpha" });

    expect(observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: `${CHILD_A}:late-step`,
      title: "Inspect code",
      status: "completed",
    }, meta)).toBeNull();
    expect(events.some((event) =>
      event.type === "subagent.updated"
      && event.agentId === "swarm-legacy-late"
      && event.entries?.some((entry) => entry.kind === "tool" && entry.itemId === "late-step"),
    )).toBe(true);
  });

  it("evicts completed non-launch calls before active launch calls when tracked parent calls reach the cap", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "swarm-keep-me",
      kind: "other",
      title: "Running swarm",
      status: "completed",
      rawInput: { action: "add", name: "keeper", brief: "Stay tracked" },
    }, meta);

    for (let i = 0; i < 270; i += 1) {
      observer.onUpdate!({
        sessionUpdate: "tool_call",
        toolCallId: `noise-${i}`,
        kind: "read",
        title: `Read file ${i}`,
        status: "completed",
      }, meta);
    }

    const lateOut = observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "swarm-keep-me",
      status: "completed",
      rawOutput: { workers: [{ conversation_id: CHILD_A, name: "keeper" }] },
    }, meta);
    expect(lateOut).toMatchObject({ title: "Add swarm worker @keeper" });

    expect(observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: `${CHILD_A}:kept-step`,
      title: "Still bound",
      status: "completed",
    }, meta)).toBeNull();
    expect(events.some((event) =>
      event.type === "subagent.updated"
      && event.agentId === "swarm-keep-me"
      && event.entries?.some((entry) => entry.kind === "tool" && entry.itemId === "kept-step"),
    )).toBe(true);
  });

  it("isolates liveText redaction buffers per childToolCallId across concurrent completions and interleaved chunks", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-concurrent",
      kind: "other",
      title: "Running invoke_subagent",
      status: "completed",
      rawInput: { Role: "Concurrent", Prompt: "Run two tools" },
      rawOutput: { conversationId: CHILD_A },
    }, meta);

    // Case 1: tool A streams a secret prefix, tool B completes (without chunks), tool A streams secret suffix.
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:tool-a`,
      content: { type: "text", text: "token=FIRSTSECRET1234" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: `${CHILD_A}:tool-b`,
      title: "Sibling tool",
      status: "completed",
    }, meta);
    expect(events.at(-1)).toEqual({
      type: "subagent.updated",
      agentId: "inv-concurrent",
      entries: [{ kind: "tool", itemId: "tool-b", name: "Sibling tool", ok: true }],
    });
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:tool-a`,
      content: { type: "text", text: "SECONDSECRET5678\ndone" },
    }, meta);
    for (const ev of events.filter((event) => event.type === "subagent.updated")) {
      const serialized = JSON.stringify(ev);
      expect(serialized).not.toContain("FIRSTSECRET1234");
      expect(serialized).not.toContain("SECONDSECRET5678");
    }
    expect(events.at(-1)).toMatchObject({ type: "subagent.updated", agentId: "inv-concurrent", liveText: expect.stringContaining("done") });

    // Completing tool A clears its active liveText.
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: `${CHILD_A}:tool-a`,
      status: "completed",
    }, meta);
    expect(events.at(-1)).toMatchObject({ type: "subagent.updated", agentId: "inv-concurrent", liveText: "" });

    // Case 2: interleaved chunks from tool C and tool D, with D completing mid-stream of C.
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:tool-c`,
      content: { type: "text", text: "password=ALPHA_SECRET_1111" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:tool-d`,
      content: { type: "text", text: "progress on tool D" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: `${CHILD_A}:tool-d`,
      status: "completed",
    }, meta);
    expect(events.at(-1)).toMatchObject({ type: "subagent.updated", agentId: "inv-concurrent", liveText: "" });
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:tool-c`,
      content: { type: "text", text: "BETA_SECRET_2222\nfinished-c" },
    }, meta);
    for (const ev of events.filter((event) => event.type === "subagent.updated")) {
      const serialized = JSON.stringify(ev);
      expect(serialized).not.toContain("ALPHA_SECRET_1111");
      expect(serialized).not.toContain("BETA_SECRET_2222");
    }
    expect(events.at(-1)).toMatchObject({
      type: "subagent.updated",
      agentId: "inv-concurrent",
      liveText: expect.stringContaining("finished-c"),
    });
  });

  it("keeps built-in credential recognition working when a held word scrubber masks a credential label across single and split chunks", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-word-mask",
      kind: "other",
      title: "Running invoke_subagent",
      status: "completed",
      rawInput: { Role: "WordMask", Prompt: "Stream token output" },
      rawOutput: { conversationId: CHILD_A },
    }, meta);

    const removeWordScrubber = addHeldWordScrubber((text) => text.replaceAll("token", HELD_SECRET_MASK));
    try {
      observer.onUpdate!({
        sessionUpdate: "tool_call_content_chunk",
        toolCallId: `${CHILD_A}:word-split`,
        content: { type: "text", text: "token=FIRSTVALUE1234" },
      }, meta);
      observer.onUpdate!({
        sessionUpdate: "tool_call_content_chunk",
        toolCallId: `${CHILD_A}:word-split`,
        content: { type: "text", text: "SECONDVALUE5678\ndone" },
      }, meta);
      for (const ev of [events.at(-2), events.at(-1)]) {
        const serialized = JSON.stringify(ev);
        expect(serialized).not.toContain("token");
        expect(serialized).not.toContain("FIRSTVALUE1234");
        expect(serialized).not.toContain("SECONDVALUE5678");
        expect(serialized).toContain(HELD_SECRET_MASK);
        expect(serialized).toContain("«redacted ");
      }
      expect(events.at(-1)).toMatchObject({
        type: "subagent.updated",
        agentId: "inv-word-mask",
        liveText: `${HELD_SECRET_MASK}=«redacted 29 chars»\ndone`,
      });

      // Also when initial value is shorter than the 8-char floor before the follow-up chunk arrives.
      observer.onUpdate!({
        sessionUpdate: "tool_call_content_chunk",
        toolCallId: `${CHILD_A}:word-short-split`,
        content: { type: "text", text: "token=abc" },
      }, meta);
      observer.onUpdate!({
        sessionUpdate: "tool_call_content_chunk",
        toolCallId: `${CHILD_A}:word-short-split`,
        content: { type: "text", text: "defghijk\nok" },
      }, meta);
      expect(events.at(-2)).toMatchObject({ liveText: `${HELD_SECRET_MASK}=abc` });
      expect(events.at(-1)).toMatchObject({ liveText: `${HELD_SECRET_MASK}=«redacted 11 chars»\nok` });
    } finally {
      removeWordScrubber();
    }
  });

  it("preserves URL userinfo redaction across >4000-char usernames, mid-username and short-password splits, without falsely redacting long non-secret URLs", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-long-url",
      kind: "other",
      title: "Running invoke_subagent",
      status: "completed",
      rawInput: { Role: "UrlStreamer", Prompt: "Stream URLs" },
      rawOutput: { conversationId: CHILD_A },
    }, meta);

    // 1. 4500-char username + password split across two chunks.
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:url-4500`,
      content: { type: "text", text: `https://${"u".repeat(4_500)}:secretpass12` },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:url-4500`,
      content: { type: "text", text: "moresecret34@example.com/path" },
    }, meta);
    for (const ev of [events.at(-2), events.at(-1)]) {
      const serialized = JSON.stringify(ev);
      expect(serialized).not.toContain("secretpass12");
      expect(serialized).not.toContain("moresecret34");
      expect(serialized).not.toContain("a://");
    }
    const url4500Final = (events.at(-1) as Extract<AcpTurnObserverEvent, { type: "subagent.updated" }>).liveText ?? "";
    expect(url4500Final).toContain(":«redacted 24 chars»@example.com/path");

    // 2. First chunk ends mid-username before colon.
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:url-mid-user`,
      content: { type: "text", text: `https://${"u".repeat(4_500)}` },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:url-mid-user`,
      content: { type: "text", text: ":secretpass12" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:url-mid-user`,
      content: { type: "text", text: "moresecret34@example.com/path" },
    }, meta);
    for (const ev of [events.at(-2), events.at(-1)]) {
      const serialized = JSON.stringify(ev);
      expect(serialized).not.toContain("secretpass12");
      expect(serialized).not.toContain("moresecret34");
      expect(serialized).not.toContain("a://");
    }
    expect((events.at(-1) as Extract<AcpTurnObserverEvent, { type: "subagent.updated" }>).liveText).toContain("@example.com/path");

    // 3. First chunk ends mid-short-password (< 8 chars) before the URL_USERINFO_TAIL floor is reached.
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:url-short-pass`,
      content: { type: "text", text: `https://${"u".repeat(4_500)}:abc` },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:url-short-pass`,
      content: { type: "text", text: "defgh123@example.com/path" },
    }, meta);
    const shortPassFinal = (events.at(-1) as Extract<AcpTurnObserverEvent, { type: "subagent.updated" }>).liveText ?? "";
    expect(shortPassFinal).not.toContain(":abc");
    expect(shortPassFinal).not.toContain("defgh123");
    expect(shortPassFinal).not.toContain("a://");
    expect(shortPassFinal).toContain(":«redacted 11 chars»@example.com/path");

    // 4. Long hostname without colon + normal /path stays unredacted with no duplicated scheme.
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:url-non-secret`,
      content: { type: "text", text: `https://${"h".repeat(4_500)}` },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:url-non-secret`,
      content: { type: "text", text: "/normal/path?ok=1" },
    }, meta);
    const nonSecretFinal = (events.at(-1) as Extract<AcpTurnObserverEvent, { type: "subagent.updated" }>).liveText ?? "";
    expect(nonSecretFinal).toContain("hhhh/normal/path?ok=1");
    expect(nonSecretFinal).not.toContain("«redacted");
    expect(nonSecretFinal).not.toContain("a://");

    // 5. Long hostname + short port + /path stays unredacted.
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:url-port`,
      content: { type: "text", text: `https://${"h".repeat(4_500)}:8080` },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:url-port`,
      content: { type: "text", text: "/api/health" },
    }, meta);
    const portFinal = (events.at(-1) as Extract<AcpTurnObserverEvent, { type: "subagent.updated" }>).liveText ?? "";
    expect(portFinal).toContain("hhhh:8080/api/health");
    expect(portFinal).not.toContain("«redacted");
    expect(portFinal).not.toContain("a://");
  });

  it("flushes unambiguous pending queues on sibling failure, waits when multiple queues remain for one agent, and falls back on settle", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-fail-sib",
      kind: "other",
      title: "Run invoke_subagent",
      status: "in_progress",
      rawInput: { Role: "Failing", Prompt: "Fail" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-survive",
      kind: "other",
      title: "Run invoke_subagent",
      status: "in_progress",
      rawInput: { Role: "Survivor", Prompt: "Run" },
    }, meta);

    // Two distinct unknown child sessions queue while both launches are unmapped.
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: `${CHILD_B}:b-only`,
      title: "Beta step",
      status: "completed",
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: `${CHILD_C}:c-only`,
      title: "Extra step",
      status: "completed",
    }, meta);

    // Sibling fails -> 1 unmapped agent remains, but 2 pending queues remain (still ambiguous), so wait until settle.
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "inv-fail-sib",
      status: "failed",
      rawOutput: "boom",
    }, meta);
    expect(events.filter((event) => event.type === "subagent.updated")).toHaveLength(0);

    // Fallback on settle assigns the first queued child to the remaining unmapped agent before completing it.
    observer.onSettle!({ ok: true, stopReason: null });
    expect(events.some((event) =>
      event.type === "subagent.updated"
      && event.agentId === "inv-survive"
      && event.entries?.some((entry) => entry.kind === "tool" && entry.itemId === "b-only"),
    )).toBe(true);
  });

  it("caps pending forwarded updates by byte budget, suppresses post-drop suffix chunks, and releases bytes on flush and settle", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-a",
      kind: "other",
      title: "Run invoke_subagent",
      status: "in_progress",
      rawInput: { Role: "Alpha", Prompt: "Work A" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-b",
      kind: "other",
      title: "Run invoke_subagent",
      status: "in_progress",
      rawInput: { Role: "Beta", Prompt: "Work B" },
    }, meta);

    // Fill the 256 KiB pending byte budget with two 120 KiB chunks for CHILD_A (~240 KiB total).
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:chunk-big`,
      content: { type: "text", text: "a".repeat(120 * 1024) },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:chunk-big`,
      content: { type: "text", text: "b".repeat(120 * 1024) },
    }, meta);

    // Third 30 KiB chunk for CHILD_B overflows the 256 KiB budget -> dropped (and follow-up suffix for same tool dropped too).
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_B}:overflow-tool`,
      content: { type: "text", text: `token=${"X".repeat(30 * 1024)}` },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_B}:overflow-tool`,
      content: { type: "text", text: "LEAKED_SUFFIX_9999\n" },
    }, meta);

    // Binding CHILD_A flushes and releases its ~240 KiB from the pending byte budget!
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "inv-a",
      status: "completed",
      rawOutput: { conversationId: CHILD_A },
    }, meta);

    // Bind CHILD_B explicitly: overflow-tool's suffix must NOT have been queued or flushed unredacted.
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "inv-b",
      status: "completed",
      rawOutput: { conversationId: CHILD_B },
    }, meta);
    expect(events.filter((event) =>
      event.type === "subagent.updated"
      && event.agentId === "inv-b"
      && event.liveText !== undefined,
    )).toHaveLength(0);
    expect(JSON.stringify(events)).not.toContain("LEAKED_SUFFIX_9999");

    // Launch two more unmapped agents and queue a 200 KiB chunk -> proves previous 240 KiB was released on flush.
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-c",
      kind: "other",
      title: "Run invoke_subagent",
      status: "in_progress",
      rawInput: { Role: "Gamma", Prompt: "Work C" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-d",
      kind: "other",
      title: "Run invoke_subagent",
      status: "in_progress",
      rawInput: { Role: "Delta", Prompt: "Work D" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_C}:fresh-chunk`,
      content: { type: "text", text: `${"c".repeat(200 * 1024)}RELEASED_MARKER` },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "inv-c",
      status: "completed",
      rawOutput: { conversationId: CHILD_C },
    }, meta);
    expect(events.some((event) =>
      event.type === "subagent.updated"
      && event.agentId === "inv-c"
      && event.liveText?.includes("RELEASED_MARKER"),
    )).toBe(true);

    // Settle releases remaining state cleanly.
    observer.onSettle!({ ok: true, stopReason: null });
  });

  it("preserves pending credential labels and auth schemes across overlap cuts without over-redacting prose", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-cred-ws",
      kind: "other",
      title: "Run invoke_subagent",
      status: "completed",
      rawInput: { Role: "CredWs", Prompt: "Stream padded credentials" },
      rawOutput: { conversationId: CHILD_A },
    }, meta);

    const streamPair = (toolId: string, first: string, second: string): string[] => {
      const before = events.length;
      observer.onUpdate!({
        sessionUpdate: "tool_call_content_chunk",
        toolCallId: `${CHILD_A}:${toolId}`,
        content: { type: "text", text: first },
      }, meta);
      observer.onUpdate!({
        sessionUpdate: "tool_call_content_chunk",
        toolCallId: `${CHILD_A}:${toolId}`,
        content: { type: "text", text: second },
      }, meta);
      return events
        .slice(before)
        .filter((e): e is Extract<AcpTurnObserverEvent, { type: "subagent.updated" }> => e.type === "subagent.updated")
        .map((e) => e.liveText ?? "");
    };

    const kvOutputs = streamPair("kv-spaces", `token=${" ".repeat(4_500)}`, "FIRSTVALUE1234\ndone");
    expect(kvOutputs.join("\n")).not.toContain("FIRSTVALUE1234");
    expect(kvOutputs.at(-1)).toContain("«redacted 14 chars»\ndone");

    const kvMidCut = streamPair("kv-mid-word", `token=${" ".repeat(510)}`, "MIDCUTSECRET12\ndone");
    expect(kvMidCut.join("\n")).not.toContain("MIDCUTSECRET12");
    expect(kvMidCut.at(-1)).toContain("«redacted 14 chars»\ndone");

    const kvPartial = streamPair("kv-partial", `token=${" ".repeat(4_500)}abc`, "defgh1234\ndone");
    expect(kvPartial.join("\n")).not.toContain("defgh1234");
    expect(kvPartial.at(-1)).toContain("«redacted 12 chars»\ndone");

    const bearerOpaque = streamPair("bearer-opaque", `Bearer ${" ".repeat(4_500)}`, "ABCDEFGHIJKL1234\ndone");
    expect(bearerOpaque.join("\n")).not.toContain("ABCDEFGHIJKL1234");
    expect(bearerOpaque.at(-1)).toContain("«redacted 16 chars»\ndone");

    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123456";
    const bearerJwt = streamPair("bearer-jwt", `Bearer ${" ".repeat(4_500)}`, `${jwt}\ndone`);
    expect(bearerJwt.join("\n")).not.toContain("eyJhbGci");
    expect(bearerJwt.join("\n")).not.toContain("signature123456");
    expect(bearerJwt.at(-1)).toContain(`«redacted ${jwt.length} chars»\ndone`);

    const basicOutputs = streamPair("basic-auth", `Authorization: Basic${" ".repeat(4_500)}`, "dXNlcjpwYXNz\ndone");
    expect(basicOutputs.join("\n")).not.toContain("dXNlcjpwYXNz");
    expect(basicOutputs.at(-1)).toContain("«redacted 12 chars»\ndone");

    const quotedOpenLead = streamPair("quoted-open-lead", `api_key=${" ".repeat(4_500)}"`, 'FIRSTVALUE1234"\ndone');
    expect(quotedOpenLead.join("\n")).not.toContain("FIRSTVALUE1234");
    expect(quotedOpenLead.at(-1)).toContain('"«redacted 14 chars»"\ndone');

    const quotedLongSecret = streamPair("quoted-long-secret", `api_key="${"A".repeat(4_500)}`, 'TAIL_SECRET"\ndone');
    expect(quotedLongSecret.join("\n")).not.toContain("TAIL_SECRET");
    expect(quotedLongSecret.at(-1)).toContain('"\ndone');

    const flagOutputs = streamPair("secret-flag", `--token${" ".repeat(4_500)}`, "FLAGSECRET1234\ndone");
    expect(flagOutputs.join("\n")).not.toContain("FLAGSECRET1234");
    expect(flagOutputs.at(-1)).toContain("«redacted 14 chars»\ndone");

    const suffixOutputs = streamPair("suffix-key", `X_KEY${" ".repeat(4_500)}="`, "SUFFIXSECRET1234");
    expect(suffixOutputs.join("\n")).not.toContain("SUFFIXSECRET1234");
    expect(suffixOutputs.at(-1)).toContain("«redacted 16 chars»");

    // Non-secret prose and flags stay unredacted and clear pending context.
    const shortVal = streamPair("non-secret-short", `token=${" ".repeat(4_500)}`, "short\ndone");
    expect(shortVal.at(-1)).toContain("short\ndone");
    expect(shortVal.at(-1)).not.toContain("«redacted ");

    const proseVal = streamPair("non-secret-prose", `token=${" ".repeat(4_500)}`, "normal prose\nLONGWORD123456");
    expect(proseVal.at(-1)).toContain("normal prose\nLONGWORD123456");
    expect(proseVal.at(-1)).not.toContain("«redacted ");

    const nextFlagVal = streamPair("non-secret-flag", `--token${" ".repeat(4_500)}`, "--other-flag");
    expect(nextFlagVal.at(-1)).toContain("--other-flag");
    expect(nextFlagVal.at(-1)).not.toContain("«redacted ");
  });

  it("suppresses post-bind continuation when a 33rd unbound child is rejected by the pending child-session cap", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-cap-1",
      kind: "other",
      title: "Run invoke_subagent",
      status: "in_progress",
      rawInput: { Role: "One", Prompt: "Work 1" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-cap-2",
      kind: "other",
      title: "Run invoke_subagent",
      status: "in_progress",
      rawInput: { Role: "Two", Prompt: "Work 2" },
    }, meta);

    for (let i = 1; i <= 32; i += 1) {
      const childId = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      observer.onUpdate!({
        sessionUpdate: "tool_call",
        toolCallId: `${childId}:step`,
        title: `Pending ${i}`,
        status: "in_progress",
      }, meta);
    }

    const child33 = "00000000-0000-4000-8000-000000000033";
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${child33}:dropped-tool`,
      content: { type: "text", text: "token=PREFIX_DROPPED_" },
    }, meta);

    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "inv-cap-1",
      status: "completed",
      rawOutput: { conversationId: child33 },
    }, meta);

    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${child33}:dropped-tool`,
      content: { type: "text", text: "LEAKED_CHILD33_SUFFIX\n" },
    }, meta);
    expect(events.filter((event) =>
      event.type === "subagent.updated"
      && event.agentId === "inv-cap-1"
      && event.liveText !== undefined,
    )).toHaveLength(0);
    expect(JSON.stringify(events)).not.toContain("LEAKED_CHILD33_SUFFIX");

    // Completing the suppressed tool clears its entry; a new tool on the same child still previews normally.
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: `${child33}:dropped-tool`,
      status: "completed",
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${child33}:fresh-tool`,
      content: { type: "text", text: "healthy preview" },
    }, meta);
    expect(events.at(-1)).toMatchObject({
      type: "subagent.updated",
      agentId: "inv-cap-1",
      liveText: "healthy preview",
    });
  });

  it("bounds suppressed-tool tracking under 1,000 distinct oversized chunks by failing closed on live previews until settle", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-flood-1",
      kind: "other",
      title: "Run invoke_subagent",
      status: "in_progress",
      rawInput: { Role: "Flood 1", Prompt: "Work 1" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-flood-2",
      kind: "other",
      title: "Run invoke_subagent",
      status: "in_progress",
      rawInput: { Role: "Flood 2", Prompt: "Work 2" },
    }, meta);

    const oversized = `token=${"x".repeat(260 * 1024)}`;
    for (let i = 0; i < 1_000; i += 1) {
      observer.onUpdate!({
        sessionUpdate: "tool_call_content_chunk",
        toolCallId: `${CHILD_A}:big-${i}`,
        content: { type: "text", text: oversized },
      }, meta);
    }

    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "inv-flood-1",
      status: "completed",
      rawOutput: { conversationId: CHILD_A },
    }, meta);

    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:big-0`,
      content: { type: "text", text: "LEAKED_FLOOD_0\n" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:big-999`,
      content: { type: "text", text: "LEAKED_FLOOD_999\n" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:new-tool-after-cap`,
      content: { type: "text", text: "DISABLED_UNTIL_SETTLE" },
    }, meta);

    expect(events.filter((event) =>
      event.type === "subagent.updated"
      && event.agentId === "inv-flood-1"
      && event.liveText !== undefined,
    )).toHaveLength(0);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("LEAKED_FLOOD_0");
    expect(serialized).not.toContain("LEAKED_FLOOD_999");
    expect(serialized).not.toContain("DISABLED_UNTIL_SETTLE");

    // Non-chunk tool updates still render while live previews are disabled.
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: `${CHILD_A}:tool-entry`,
      title: "Run check",
      status: "completed",
    }, meta);
    expect(events.at(-1)).toMatchObject({
      type: "subagent.updated",
      agentId: "inv-flood-1",
      entries: [expect.objectContaining({ itemId: "tool-entry", ok: true })],
    });

    // Settling clears the fail-closed switch so a subsequent turn can stream previews again.
    observer.onSettle!({ ok: true, stopReason: null });
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-next-turn",
      kind: "other",
      title: "Run invoke_subagent",
      status: "completed",
      rawInput: { Role: "Next", Prompt: "Fresh turn" },
      rawOutput: { conversationId: CHILD_B },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_B}:fresh`,
      content: { type: "text", text: "restored live preview" },
    }, meta);
    expect(events.at(-1)).toMatchObject({
      type: "subagent.updated",
      agentId: "inv-next-turn",
      liveText: "restored live preview",
    });
  });

  it("suppresses subsequent chunks for an evicted live tool buffer until that tool completes", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-evict",
      kind: "other",
      title: "Run invoke_subagent",
      status: "completed",
      rawInput: { Role: "Evictor", Prompt: "Many concurrent tools" },
      rawOutput: { conversationId: CHILD_A },
    }, meta);

    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:tool-0`,
      content: { type: "text", text: "token=" },
    }, meta);

    // 32 newer tools fill and evict tool-0 past MAX_LIVE_BUFFERS_PER_AGENT (32).
    for (let i = 1; i <= 32; i += 1) {
      observer.onUpdate!({
        sessionUpdate: "tool_call_content_chunk",
        toolCallId: `${CHILD_A}:tool-${i}`,
        content: { type: "text", text: `tool-${i}` },
      }, meta);
    }

    const countBeforeEvictedContinuation = events.length;
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:tool-0`,
      content: { type: "text", text: "EVICTED_SECRET_9999\n" },
    }, meta);
    expect(events).toHaveLength(countBeforeEvictedContinuation);
    expect(JSON.stringify(events)).not.toContain("EVICTED_SECRET_9999");

    // Once tool-0 completes, its suppression entry is released.
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: `${CHILD_A}:tool-0`,
      status: "completed",
    }, meta);
    expect(events.at(-1)).toMatchObject({
      type: "subagent.updated",
      agentId: "inv-evict",
      entries: [expect.objectContaining({ itemId: "tool-0", ok: true })],
    });
  });

  it("suppresses subsequent live chunks when depth truncation drops whole or partial chunk text", () => {
    const nestContent = (leaf: unknown, levels: number): unknown => {
      let current: unknown = leaf;
      for (let i = 0; i < levels; i += 1) current = { content: current };
      return current;
    };

    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    // Stray zero-unmapped chunk truncated past depth 32 must still suppress that tool once bound.
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:stray-deep`,
      content: nestContent({ type: "text", text: "token=" }, 34),
    }, meta);

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-deep-a",
      kind: "other",
      title: "Run invoke_subagent",
      status: "in_progress",
      rawInput: { Role: "Deep A", Prompt: "Check nested chunks" },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-deep-b",
      kind: "other",
      title: "Run invoke_subagent",
      status: "in_progress",
      rawInput: { Role: "Deep B", Prompt: "Second unmapped launch" },
    }, meta);

    // Unbound queued path (2 unmapped agents): mixed-depth chunk with shallow + deep branches drops and suppresses.
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_B}:queued-mixed`,
      content: [
        { type: "text", text: "SHOULD_NOT_EMIT_PARTIAL " },
        nestContent({ type: "text", text: "token=" }, 34),
      ],
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_B}:queued-mixed`,
      content: { type: "text", text: "SECRET_SUFFIX_1234\ndone" },
    }, meta);

    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "inv-deep-a",
      status: "completed",
      rawOutput: { conversationId: CHILD_A },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "inv-deep-b",
      status: "completed",
      rawOutput: { conversationId: CHILD_B },
    }, meta);

    // Follow-up to the stray deeply nested chunk on CHILD_A stays suppressed.
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:stray-deep`,
      content: { type: "text", text: "SECRET_SUFFIX_1234\ndone" },
    }, meta);

    // (a) Bound agent: deeply nested token=... drops completely and suppresses follow-up suffix.
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:bound-deep`,
      content: nestContent({ type: "text", text: "token=" }, 34),
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:bound-deep`,
      content: { type: "text", text: "SECRET_SUFFIX_1234\ndone" },
    }, meta);

    // (b) Bound agent: mixed-depth chunk (shallow sibling + branch past depth 32) drops completely and suppresses follow-up suffix.
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:bound-mixed`,
      delta: "SHOULD_NOT_EMIT_DELTA ",
      content: [
        { type: "text", text: "SHOULD_NOT_EMIT_SHALLOW " },
        nestContent({ type: "text", text: "token=" }, 34),
      ],
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:bound-mixed`,
      content: { type: "text", text: "SECRET_SUFFIX_1234\ndone" },
    }, meta);

    // Bound agent: prior shallow preview on a tool is cleared if a later chunk on that tool is depth-truncated.
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:prior-then-deep`,
      content: { type: "text", text: "initial preview" },
    }, meta);
    expect(events.at(-1)).toMatchObject({
      type: "subagent.updated",
      agentId: "inv-deep-a",
      liveText: "initial preview",
    });
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:prior-then-deep`,
      content: nestContent({ type: "text", text: "token=" }, 34),
    }, meta);
    expect(events.at(-1)).toMatchObject({
      type: "subagent.updated",
      agentId: "inv-deep-a",
      liveText: "",
    });
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:prior-then-deep`,
      content: { type: "text", text: "SECRET_SUFFIX_1234\ndone" },
    }, meta);

    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("SECRET_SUFFIX_1234");
    expect(serialized).not.toContain("SHOULD_NOT_EMIT_PARTIAL");
    expect(serialized).not.toContain("SHOULD_NOT_EMIT_DELTA");
    expect(serialized).not.toContain("SHOULD_NOT_EMIT_SHALLOW");

    // Completing the suppressed tool clears suppression; clean tools still preview normally.
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: `${CHILD_A}:bound-deep`,
      status: "completed",
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:clean-tool`,
      content: { type: "text", text: "safe preview" },
    }, meta);
    expect(events.at(-1)).toMatchObject({
      type: "subagent.updated",
      agentId: "inv-deep-a",
      liveText: "safe preview",
    });
  });

  it("clears published liveText previews before discarding tracking state when fail-closed cap hits", () => {
    const events: AcpTurnObserverEvent[] = [];
    const observer = createAntigravitySubagentTracker((event) => events.push(event), () => ROOT_SESSION);
    const meta = { sessionId: ROOT_SESSION };

    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-cap-clear",
      kind: "other",
      title: "Run invoke_subagent",
      status: "completed",
      rawInput: { Role: "Cap Clear", Prompt: "Stream 289 tools" },
      rawOutput: { conversationId: CHILD_A },
    }, meta);
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: "inv-peer-live",
      kind: "other",
      title: "Run invoke_subagent",
      status: "completed",
      rawInput: { Role: "Peer Live", Prompt: "Active preview on sibling" },
      rawOutput: { conversationId: CHILD_B },
    }, meta);

    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_B}:peer-tool`,
      content: { type: "text", text: "peer active preview" },
    }, meta);

    // 32 live buffers + 256 evictions fill MAX_SUPPRESSED_LIVE_TOOLS (256); tool-288 (289th tool) trips fail-closed.
    for (let i = 0; i < 289; i += 1) {
      observer.onUpdate!({
        sessionUpdate: "tool_call_content_chunk",
        toolCallId: `${CHILD_A}:tool-${i}`,
        content: { type: "text", text: `preview-${i}` },
      }, meta);
    }

    const capClearUpdates = events.filter(
      (event): event is Extract<AcpTurnObserverEvent, { type: "subagent.updated" }> =>
        event.type === "subagent.updated" && event.agentId === "inv-cap-clear" && event.liveText !== undefined,
    );
    expect(capClearUpdates.at(-2)).toMatchObject({ agentId: "inv-cap-clear", liveText: "preview-287" });
    expect(capClearUpdates.at(-1)).toMatchObject({ agentId: "inv-cap-clear", liveText: "" });

    const peerUpdates = events.filter(
      (event): event is Extract<AcpTurnObserverEvent, { type: "subagent.updated" }> =>
        event.type === "subagent.updated" && event.agentId === "inv-peer-live" && event.liveText !== undefined,
    );
    expect(peerUpdates).toEqual([
      { type: "subagent.updated", agentId: "inv-peer-live", liveText: "peer active preview" },
      { type: "subagent.updated", agentId: "inv-peer-live", liveText: "" },
    ]);

    // Subsequent chunks remain suppressed without emitting preview-288 or later text.
    const countAfterCap = events.length;
    observer.onUpdate!({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `${CHILD_A}:tool-289`,
      content: { type: "text", text: "SHOULD_NOT_EMIT_AFTER_CAP" },
    }, meta);
    expect(events).toHaveLength(countAfterCap);
    expect(JSON.stringify(events)).not.toContain("preview-288");
    expect(JSON.stringify(events)).not.toContain("SHOULD_NOT_EMIT_AFTER_CAP");
  });
});
