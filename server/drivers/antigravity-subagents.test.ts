import { describe, expect, it } from "vitest";
import { addHeldSecretScrubber, HELD_SECRET_MASK } from "../../shared/redact.ts";
import type { RuntimeEvent } from "../contracts.ts";
import { createSubagentMessages } from "../host/subagent-messages.ts";
import type { Message } from "../store.ts";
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
const CHILD_A = "11111111-2222-4333-8444-555555555555";
const CHILD_B = "22222222-3333-4444-8555-666666666666";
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
    const messages: Message[] = [];
    let seq = 0;
    const store = {
      messagesFor: () => messages,
      appendMessage: (_threadId: string, msg: Omit<Message, "id" | "at">) => {
        const next = { ...msg, id: `m-${++seq}`, at: Date.now() } as Message;
        messages.push(next);
        return next;
      },
      patchMessage: (_threadId: string, id: string, patch: Partial<Message>): Message | null => {
        const index = messages.findIndex((m) => m.id === id);
        if (index < 0) return null;
        const updated = { ...messages[index]!, ...patch };
        messages[index] = updated;
        return updated;
      },
    };
    const subagentMessages = createSubagentMessages(store);
    const emit = (payload: AcpTurnObserverEvent | { type: "turn.completed"; ok: boolean; stopReason: string | null; cost: null }) => {
      subagentMessages.onEvent({
        eventId: `e-${++seq}`,
        provider: "antigravityAgent",
        threadId: "t-1",
        turnId: "turn-1",
        createdAt: new Date().toISOString(),
        ...payload,
      } as RuntimeEvent);
    };

    const observer = createAntigravitySubagentTracker((event) => emit(event), () => ROOT_SESSION);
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
    emit({ type: "turn.completed", ok: true, stopReason: null, cost: null });

    expect(messages).toHaveLength(1);
    expect(messages[0]?.subagent).toMatchObject({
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

  it("clears previous owner on explicit rebind so no agent is stranded", () => {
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

    // Both completed without IDs, so CHILD_B heuristically binds to inv-a first.
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: `${CHILD_B}:b-first`,
      title: "First",
      status: "completed",
    }, meta);

    // Late explicit update binds CHILD_B to inv-b, releasing inv-a for CHILD_A.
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
      && event.agentId === "inv-b"
      && event.entries?.some((entry) => entry.kind === "tool" && entry.itemId === "b-second"),
    )).toBe(true);
    expect(events.some((event) =>
      event.type === "subagent.updated"
      && event.agentId === "inv-a"
      && event.entries?.some((entry) => entry.kind === "tool" && entry.itemId === "a-tool"),
    )).toBe(true);
  });

  it("overrides heuristic binding in the symmetric order when inv-a receives explicit CHILD_A before inv-b receives CHILD_B", () => {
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

    // CHILD_B arrives first and heuristically binds to inv-a.
    observer.onUpdate!({
      sessionUpdate: "tool_call",
      toolCallId: `${CHILD_B}:b-first`,
      title: "First",
      status: "completed",
    }, meta);

    // inv-a receives its late explicit CHILD_A FIRST (before inv-b receives CHILD_B).
    observer.onUpdate!({
      sessionUpdate: "tool_call_update",
      toolCallId: "inv-a",
      status: "completed",
      rawOutput: { conversationId: CHILD_A },
    }, meta);

    // CHILD_A must route to inv-a, and CHILD_B must rebind cleanly to inv-b (even before inv-b gets explicit CHILD_B).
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
});
