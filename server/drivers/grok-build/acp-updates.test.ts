import { describe, expect, it, vi } from "vitest";
import type { NestedTaskUpdate, ToolCall } from "@cursor/sdk";
import { interactionUpdates, promptUsage, streamMessageUpdates } from "./acp-updates.ts";
import { catalogFromModels, GrokBuildAccountError, readGrokBuildModels, refusesPlan } from "./account.ts";
import { promptMessage, sdkMcpServers } from "./agent-host.ts";

const call = (value: unknown) => value as ToolCall;
const nested = (taskUpdate: NestedTaskUpdate) =>
  interactionUpdates({ type: "tool-call-delta", callId: "task-1", modelCallId: "m", taskUpdate });

describe("Grok Build task updates", () => {
  it.each([
    { description: "Look up names", subagentType: { name: "Helper", kind: "search" }, title: "Look up names" },
    { description: "", subagentType: { name: "Helper", kind: "search" }, title: "Helper" },
    { description: "", subagentType: { name: "", kind: "search" }, title: "search" },
    { description: "", subagentType: { kind: "unspecified" }, title: "task" },
  ])("tags both ends of a task titled $title, including queued runs", ({ description, subagentType, title }) => {
    const args = { description, subagentType, prompt: "Find names" };
    const toolCall = call({ type: "task", args });
    const message = { type: "tool_call", agent_id: "a", run_id: "r", call_id: "c", name: "task", args } as const;
    const tagged = { toolCallId: "c", title, _meta: { grokBuild: { toolType: "task" } } };
    const start = { ...tagged, sessionUpdate: "tool_call", rawInput: args, kind: "think", status: "in_progress" };
    const end = { ...tagged, sessionUpdate: "tool_call_update", status: "completed", rawOutput: null };
    expect(interactionUpdates({ type: "tool-call-started", callId: "c", modelCallId: "m", toolCall })).toEqual([start]);
    expect(interactionUpdates({ type: "tool-call-completed", callId: "c", modelCallId: "m", toolCall })).toEqual([end]);
    expect(streamMessageUpdates({ ...message, status: "running" })).toEqual([start]);
    expect(streamMessageUpdates({ ...message, status: "error" })).toEqual([{ ...end, status: "failed" }]);
  });

  it("keeps the parent call active without forwarding file text or reasoning", () => {
    const frame = (subagentUpdate: unknown) => [{
      sessionUpdate: "tool_call_update", toolCallId: "task-1", _meta: { grokBuild: { subagentUpdate } },
    }];
    expect(nested({ type: "text-delta", text: "Checking" })).toEqual(frame({ kind: "text", text: "Checking" }));
    expect(nested({ type: "thinking-delta", text: "private thoughts" })).toEqual(frame({ kind: "heartbeat" }));
    const write = { type: "write", args: { path: "draft", fileText: "private" } };
    const result = { status: "error", error: { message: "no" } };
    expect(nested({ type: "tool-call-started", callId: "w", modelCallId: "child", toolCall: call(write) }))
      .toEqual(frame({ kind: "tool_started", callId: "w", title: "write draft", rawInput: { path: "draft", bytes: 7 } }));
    expect(nested({ type: "tool-call-completed", callId: "w", modelCallId: "child", toolCall: call({ ...write, result }) }))
      .toEqual(frame({ kind: "tool_completed", callId: "w", title: "write draft", ok: false, rawOutput: result }));
  });

  it("ignores empty, partial and bookkeeping deltas", () => {
    const ignored: NestedTaskUpdate[] = [
      { type: "text-delta", text: "" },
      { type: "partial-tool-call", callId: "w", modelCallId: "child", toolCall: call({ type: "write", args: {} }) },
      { type: "thinking-completed", thinkingDurationMs: 40 },
      { type: "step-started", stepId: 1 },
      { type: "step-completed", stepId: 1, stepDurationMs: 80 },
      { type: "tool-requests-listed", callCount: 1 },
    ];
    expect(ignored.flatMap(nested)).toEqual([]);
  });
});

describe("Grok Build updates as ACP", () => {
  it("streams partial writes without starting a second tool or copying file text into rawInput", () => {
    const part = { type: "partial-tool-call", callId: "w", modelCallId: "m" } as const;
    const args = { path: "/a", fileText: "café" };
    const toolCall = call({ type: "write", args });
    const [update] = interactionUpdates({ ...part, toolCall });
    expect(update).toMatchObject({ sessionUpdate: "tool_call_update", toolCallId: "w", kind: "edit",
      content: [{ type: "diff", path: "/a", oldText: null, newText: "café" }] });
    expect(update).not.toHaveProperty("status");
    const [started] = interactionUpdates({ ...part, type: "tool-call-started", toolCall });
    expect(started?.content).toEqual(update?.content);
    expect(started?.rawInput).toEqual({ path: "/a", bytes: 5 });
    expect(interactionUpdates({ ...part, toolCall: call({ type: "write" }) })).toEqual([]);
    expect(interactionUpdates({ ...part, toolCall: call({ type: "write", args: { path: "/a" } }) })[0]).not.toHaveProperty("content");
  });

  it("keeps empty replacements and omits diffs when only the edit path is known or arguments were truncated", () => {
    const edit = (args: object) => interactionUpdates({ type: "tool-call-started", callId: "e", modelCallId: "m", toolCall: call({ type: "edit", args }) })[0];
    expect(edit({ path: "/x", oldText: "gone", newText: "" })?.content)
      .toEqual([{ type: "diff", path: "/x", oldText: "gone", newText: "" }]);
    expect(edit({ path: "/x" })).not.toHaveProperty("content");
    const queued = { type: "tool_call", agent_id: "a", run_id: "r", call_id: "w", name: "write", status: "running" } as const;
    expect(streamMessageUpdates(queued)[0]).not.toHaveProperty("content");
    expect(streamMessageUpdates({ ...queued, args: { path: "/x", fileText: "..." }, truncated: { args: true } })[0]).not.toHaveProperty("content");
  });

  it("reports compaction status without disclosing the summary or announcing a failed compaction as complete", () => {
    const queued = { type: "summary", agent_id: "a", run_id: "r" } as const;
    for (const status of ["running", "completed", "error"] as const) {
      const updates = interactionUpdates(status === "running" ? { type: "summary-started" } : { type: "summary-completed", failed: status === "error" });
      expect(updates).toEqual([{ sessionUpdate: "session_info_update", _meta: { grokBuild: { summary: status } } }]);
      expect(streamMessageUpdates({ ...queued, status })).toEqual(updates);
    }
    expect(interactionUpdates({ type: "summary", summary: "private" })).toEqual([]);
  });

  it("names a shell call by its command and keeps the command for the person's card", () => {
    const [started] = interactionUpdates({ type: "tool-call-started", callId: "c1", modelCallId: "m", toolCall: call({ type: "shell", args: { command: "ls -la", workingDirectory: "/w" } }) });
    expect(started).toEqual({ sessionUpdate: "tool_call", toolCallId: "c1", title: "ls -la", kind: "execute", status: "in_progress", rawInput: { command: "ls -la", cwd: "/w" } });
  });

  it("preserves toolSummary on started and partial tool updates even when rawInput omits large fields", () => {
    const [started] = interactionUpdates({
      type: "tool-call-started",
      callId: "e-sum",
      modelCallId: "m",
      toolCall: call({ type: "edit", args: { path: "/a.ts", oldText: "a", newText: "b", toolSummary: "Update a.ts" } }),
    });
    expect(started).toMatchObject({ sessionUpdate: "tool_call", toolCallId: "e-sum", toolSummary: "Update a.ts" });
    const [partial] = interactionUpdates({
      type: "partial-tool-call",
      callId: "e-sum",
      modelCallId: "m",
      toolCall: call({ type: "edit", args: { path: "/a.ts", oldText: "a", newText: "b", toolSummary: "Update a.ts" } }),
    });
    expect(partial).toMatchObject({ sessionUpdate: "tool_call_update", toolCallId: "e-sum", toolSummary: "Update a.ts" });
  });

  it("turns the to-do list into a plan, dropping cancelled items", () => {
    const updates = interactionUpdates({ type: "tool-call-completed", callId: "c2", modelCallId: "m", toolCall: call({
      type: "updateTodos",
      args: { todos: [{ content: "Read", status: "completed" }, { content: "Write", status: "inProgress" }, { content: "Skip", status: "cancelled" }] },
      result: { status: "success", value: {} },
    }) });
    expect(updates[1]).toEqual({ sessionUpdate: "plan", entries: [
      { content: "Read", status: "completed", priority: "medium" },
      { content: "Write", status: "in_progress", priority: "medium" },
    ] });
  });

  it("marks a failed call failed and passes an MCP tool's image on", () => {
    const failed = interactionUpdates({ type: "tool-call-completed", callId: "c3", modelCallId: "m", toolCall: call({ type: "read", args: { path: "/x" }, result: { status: "error", error: { message: "no" } } }) });
    expect(failed[0]).toMatchObject({ status: "failed", title: "read /x" });
    const image = interactionUpdates({ type: "tool-call-completed", callId: "c4", modelCallId: "m", toolCall: call({
      type: "mcp", args: { providerIdentifier: "browser", toolName: "screenshot" },
      result: { status: "success", value: { content: [{ image: { data: "AAAA", mimeType: "image/png" } }] } },
    }) });
    expect(image[0]).toMatchObject({ title: "browser.screenshot", content: [{ type: "content", content: { type: "image", data: "AAAA", mimeType: "image/png" } }] });
  });

  it("reports what the model's window held and the run's tokens with cache reads inside the input", () => {
    expect(interactionUpdates({ type: "model-call-completed", modelCallId: "m", usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 30, cacheWriteTokens: 5 } }))
      .toEqual([{ sessionUpdate: "usage_update", used: 45 }]);
    expect(promptUsage({ inputTokens: 10, outputTokens: 2, cacheReadTokens: 30, cacheWriteTokens: 5, totalTokens: 47 }))
      .toEqual({ inputTokens: 15, outputTokens: 2, cachedReadTokens: 30, totalTokens: 47 });
    expect(promptUsage(undefined)).toBeUndefined();
  });

  it("forwards a finished summary as a compaction", () => {
    expect(interactionUpdates({ type: "summary-started" })).toEqual([{ sessionUpdate: "session_info_update", _meta: { grokBuild: { summary: "running" } } }]);
    expect(interactionUpdates({ type: "summary-completed" })).toEqual([{ sessionUpdate: "session_info_update", _meta: { grokBuild: { summary: "completed" } } }]);
    expect(interactionUpdates({ type: "summary-completed", failed: true })).toEqual([{ sessionUpdate: "session_info_update", _meta: { grokBuild: { summary: "error" } } }]);
    expect(streamMessageUpdates({ type: "summary", agent_id: "a", run_id: "r", status: "completed" }))
      .toEqual([{ sessionUpdate: "session_info_update", _meta: { grokBuild: { summary: "completed" } } }]);
    expect(streamMessageUpdates({ type: "summary", agent_id: "a", run_id: "r", status: "error" }))
      .toEqual([{ sessionUpdate: "session_info_update", _meta: { grokBuild: { summary: "error" } } }]);
  });

  it("reads a queued run's stream the same way", () => {
    expect(streamMessageUpdates({ type: "assistant", agent_id: "a", run_id: "r", message: { role: "assistant", content: [{ type: "text", text: "Hi" }] } }))
      .toEqual([{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi" } }]);
    expect(streamMessageUpdates({ type: "tool_call", agent_id: "a", run_id: "r", call_id: "c", name: "shell", status: "error", args: { command: "x" } })[0])
      .toMatchObject({ sessionUpdate: "tool_call_update", status: "failed" });
  });
});

describe("Grok Build prompts and servers", () => {
  it("joins text blocks and keeps only well-formed images", () => {
    expect(promptMessage([{ type: "text", text: "a" }, { type: "image", data: "B64", mimeType: "image/png" }, { type: "image", data: "x" }, { type: "text", text: "b" }]))
      .toEqual({ text: "a\n\nb", images: [{ data: "B64", mimeType: "image/png" }] });
  });

  it("maps ACP's MCP servers to the SDK's, http and stdio, and drops malformed ones", () => {
    expect(sdkMcpServers([
      { name: "agents", command: "node", args: ["proxy.js"], env: [{ name: "TOKEN", value: "t" }] },
      { type: "http", name: "browser", url: "http://127.0.0.1:1/mcp", headers: [{ name: "Authorization", value: "Bearer b" }] },
      { name: "", command: "x" },
      { name: "nothing" },
    ])).toEqual({
      agents: { type: "stdio", command: "node", args: ["proxy.js"], env: { TOKEN: "t" } },
      browser: { type: "http", url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer b" } },
    });
  });
});

describe("Grok Build account", () => {
  it("lists the account's models without following a redirect, and keeps the bundled default when offered", async () => {
    const fetch = vi.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ items: [{ id: "composer-2.5", displayName: "Composer 2.5" }, { id: "auto" }, { id: "bad id" }, { id: "auto" }] }) }));
    const models = await readGrokBuildModels("key_x", fetch);
    expect(models).toEqual([{ id: "composer-2.5", label: "Composer 2.5" }, { id: "auto", label: "auto" }]);
    expect(fetch).toHaveBeenCalledWith("https://api.cursor.com/v1/models", expect.objectContaining({ redirect: "error", headers: expect.objectContaining({ Authorization: "Bearer key_x" }) }));
    expect(catalogFromModels(models, { default: "auto", options: [{ id: "auto", label: "Auto" }] })).toEqual({
      default: "auto", options: [{ id: "composer-2.5", label: "Composer 2.5" }, { id: "auto", label: "auto" }],
    });
  });

  it("lists a model offered at standard speed and Fast as two models, so standard can be picked", async () => {
    const variants = [
      { displayName: "Composer 2.5", isDefault: true, params: [{ id: "fast", value: "true" }] },
      { displayName: "Composer 2.5", params: [{ id: "fast", value: "false" }] },
    ];
    const fetch = vi.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ items: [{ id: "composer-2.5", displayName: "Composer 2.5", variants }, { id: "grok-4.7", displayName: "Grok 4.7", variants: [{ params: [{ id: "fast", value: "false" }] }] }] }) }));
    expect(await readGrokBuildModels("key_x", fetch)).toEqual([
      { id: "composer-2.5", label: "Composer 2.5" },
      { id: "composer-2.5-fast", label: "Composer 2.5 Fast" },
      { id: "grok-4.7", label: "Grok 4.7" },
    ]);
  });

  it("projects only picker metadata and prefers live windows over manifest estimates", async () => {
    const items = [
      { id: "auto-smart", parameters: [{ id: "optimize_for", values: [{ value: "cost" }, { value: "balanced" }] }] },
      { id: "plus", variants: [{ params: [{ id: "context", value: "256k" }, { id: "reasoning_effort", value: "high" }] }] },
      { id: "unknown-window", variants: [{ params: [{ id: "context", value: "full" }] }] },
    ];
    const models = await readGrokBuildModels("key_x", async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ items }) }));
    expect(catalogFromModels(models, { default: "plus", options: [
      { id: "plus", label: "Plus", contextWindow: 500_000 },
      { id: "unknown-window", label: "Unknown", contextWindow: 128_000 },
    ] })).toEqual({ default: "plus", options: [
      { id: "auto-smart", label: "auto-smart", variants: [{ id: "cost", label: "Cost" }, { id: "balanced", label: "Balance" }] },
      { id: "plus", label: "plus", contextWindow: 256_000 },
      { id: "unknown-window", label: "unknown-window", contextWindow: 128_000 },
    ] });
  });

  it("says a refused key is a sign-out", async () => {
    const fetch = vi.fn(async () => ({ ok: false, status: 401, text: async () => "{}" }));
    await expect(readGrokBuildModels("key_x", fetch)).rejects.toMatchObject({ signedOut: true });
  });

  it.each([
    [403, { error: { message: "[plan_required] Upgrade to Pro." } }, true],
    [403, { message: "Cloud Agent is not available for free users." }, true],
    [403, { code: "CUSTOM_MESSAGE", message: "Not available for free users" }, false],
    [403, { code: "PRO_USER_ONLY", message: "This model is not included in your weekly usage" }, false],
    [401, { error: { code: "plan_required", message: "[plan_required]" } }, false],
    [402, { message: "Not available for free users" }, false],
    [429, { message: "[plan_required]" }, false],
    [503, { code: "plan_required" }, false],
  ] as const)("reads the plan verdict from HTTP %i and %j", async (status, body, planRequired) => {
    const fetch = async () => ({ ok: false, status, text: async () => JSON.stringify(body) });
    await expect(readGrokBuildModels("key_x", fetch)).rejects.toMatchObject({ status, planRequired, signedOut: status === 401 });
  });

  it("keeps a bounded, single-line account reason without the key or other body fields", async () => {
    const message = "  [plan_required]\n\tUpgrade.\u0000 key_test_echo " + "x".repeat(2_000);
    const fetch = async () => ({ ok: false, status: 403, text: async () => JSON.stringify({ error: { message }, extra: "private" }) });
    const error: unknown = await readGrokBuildModels("key_test_echo", fetch).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GrokBuildAccountError);
    const reason = (error as GrokBuildAccountError).message;
    expect(reason).toMatch(/^\[plan_required\] Upgrade\./);
    expect(reason).not.toMatch(/key_test_echo|private|\p{Cc}/u);
    expect(reason.length).toBeLessThanOrEqual(512);
    const secret = "crsr_secret_token_1234567890abcdef1234567890abcdef";
    for (const echoed of [
      " ".repeat(100) + "a".repeat(420) + " " + secret,
      secret + " " + "b".repeat(480) + " " + secret,
    ]) {
      const shiftedFetch = async () => ({ ok: false, status: 403, text: async () => JSON.stringify({ error: { code: " ", message: echoed } }) });
      const shifted: unknown = await readGrokBuildModels(secret, shiftedFetch).catch((e: unknown) => e);
      expect(shifted).toBeInstanceOf(GrokBuildAccountError);
      expect((shifted as GrokBuildAccountError).code).toBeUndefined();
      expect((shifted as GrokBuildAccountError).message).not.toContain("crsr_secret_token_");
    }
    const thirdParty = "a".repeat(500) + " ghp_1234567890abcdef1234567890abcdef1234";
    const thirdPartyErr: unknown = await readGrokBuildModels(secret, async () => ({
      ok: false, status: 403, text: async () => JSON.stringify({ error: { message: thirdParty } }),
    })).catch((e: unknown) => e);
    expect(thirdPartyErr).toBeInstanceOf(GrokBuildAccountError);
    expect((thirdPartyErr as GrokBuildAccountError).message).not.toContain("ghp_");
    expect((thirdPartyErr as GrokBuildAccountError).message.length).toBeLessThanOrEqual(512);
    const pem = "Error: -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\n-----END PRIVATE KEY-----";
    const pemErr: unknown = await readGrokBuildModels(secret, async () => ({
      ok: false, status: 403, text: async () => JSON.stringify({ error: { message: pem } }),
    })).catch((e: unknown) => e);
    expect(pemErr).toBeInstanceOf(GrokBuildAccountError);
    expect((pemErr as GrokBuildAccountError).message).not.toMatch(/MIIEvQ|\p{Cc}/u);
    expect((pemErr as GrokBuildAccountError).message.length).toBeLessThanOrEqual(512);
  });

  it("does not treat a non-JSON body as evidence about a plan", async () => {
    const fetch = async () => ({ ok: false, status: 403, text: async () => "<html>[plan_required]</html>" });
    await expect(readGrokBuildModels("key_x", fetch)).rejects.toMatchObject({ message: "Grok Build answered 403.", planRequired: false });
  });

  it("stops reading an account answer past the byte limit instead of buffering it whole", async () => {
    let pulled = 0, cancelled = false;
    const chunk = new Uint8Array(1024 * 1024);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { pulled += 1; if (pulled > 100) { controller.close(); return; } controller.enqueue(chunk); },
      cancel() { cancelled = true; },
    });
    const fetch = vi.fn(async () => ({ ok: true, status: 200, body, text: async () => { throw new Error("the whole body must not be read"); } }));
    await expect(readGrokBuildModels("key_x", fetch as never)).rejects.toBeInstanceOf(GrokBuildAccountError);
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(30);
  });
});

describe("Grok Build plan refusals", () => {
  it("reads the plan code from api.cursor.com's error answer, and the run codes the SDK names", async () => {
    const body = JSON.stringify({ error: { code: "plan_required", message: "[plan_required] Cloud Agent is not available for free users. Please upgrade to Pro." } });
    const fetch = vi.fn(async () => ({ ok: false, status: 403, text: async () => body }));
    await expect(readGrokBuildModels("key_x", fetch)).rejects.toMatchObject({ status: 403, code: "plan_required", planRequired: true, signedOut: false });
    const other = vi.fn(async () => ({ ok: false, status: 403, text: async () => JSON.stringify({ code: "feature_unavailable" }) }));
    await expect(readGrokBuildModels("key_x", other)).rejects.toMatchObject({ planRequired: false });
    expect(refusesPlan("PRO_USER_ONLY")).toBe(true);
    expect(refusesPlan("FREE_TIER_UPGRADE_REQUIRED")).toBe(true);
    expect(refusesPlan(undefined, "Cloud Agent is not available for free users.")).toBe(true);
    expect(refusesPlan("rate_limited", "Too many requests")).toBe(false);
    expect(refusesPlan("RATE_LIMITED", "[plan_required]")).toBe(false);
    expect(refusesPlan("PRO_USER_ONLY", "This model is not included in your weekly usage")).toBe(false);
  });
});
