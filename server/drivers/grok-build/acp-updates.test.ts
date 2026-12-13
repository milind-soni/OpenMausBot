import { describe, expect, it, vi } from "vitest";
import type { ToolCall } from "@cursor/sdk";
import { interactionUpdates, promptUsage, streamMessageUpdates } from "./acp-updates.ts";
import { catalogFromModels, readGrokBuildModels, refusesPlan } from "./account.ts";
import { promptMessage, sdkMcpServers } from "./agent-host.ts";

const call = (value: unknown) => value as ToolCall;

describe("Grok Build updates as ACP", () => {
  it("names a shell call by its command and keeps the command for the person's card", () => {
    const [started] = interactionUpdates({ type: "tool-call-started", callId: "c1", modelCallId: "m", toolCall: call({ type: "shell", args: { command: "ls -la", workingDirectory: "/w" } }) });
    expect(started).toEqual({ sessionUpdate: "tool_call", toolCallId: "c1", title: "ls -la", kind: "execute", status: "in_progress", rawInput: { command: "ls -la", cwd: "/w" } });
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

  it("surfaces a -fast option when a model offers both standard (fast=false) and fast (fast=true) variants", async () => {
    const fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        items: [
          {
            id: "composer-2.5",
            displayName: "Composer 2.5",
            variants: [
              { displayName: "Composer 2.5", isDefault: true, params: [{ id: "fast", value: "false" }] },
              { displayName: "Composer 2.5 Fast", params: [{ id: "fast", value: "true" }] },
            ],
          },
          {
            id: "grok-4.7",
            displayName: "Grok 4.7",
            variants: [{ displayName: "Grok 4.7", isDefault: true, params: [{ id: "fast", value: "false" }] }],
          },
        ],
      }),
    }));
    const models = await readGrokBuildModels("key_x", fetch);
    expect(models).toEqual([
      { id: "composer-2.5", label: "Composer 2.5" },
      { id: "composer-2.5-fast", label: "Composer 2.5 Fast" },
      { id: "grok-4.7", label: "Grok 4.7" },
    ]);
  });

  it("offers the bundled Composer 2.5 Fast choice when the live list names only the standard variant", async () => {
    const fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        items: [
          {
            id: "composer-2.5",
            displayName: "Composer 2.5",
            variants: [{ displayName: "Composer 2.5", isDefault: true, params: [{ id: "fast", value: "false" }] }],
          },
          {
            id: "grok-4.7",
            displayName: "Grok 4.7",
            variants: [{ displayName: "Grok 4.7", isDefault: true, params: [{ id: "fast", value: "false" }] }],
          },
        ],
      }),
    }));
    const models = await readGrokBuildModels("key_x", fetch);
    expect(models).toEqual([
      { id: "composer-2.5", label: "Composer 2.5" },
      { id: "composer-2.5-fast", label: "Composer 2.5 Fast" },
      { id: "grok-4.7", label: "Grok 4.7" },
    ]);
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

  it("says a refused key is a sign-out", async () => {
    const fetch = vi.fn(async () => ({ ok: false, status: 401, text: async () => "{}" }));
    await expect(readGrokBuildModels("key_x", fetch)).rejects.toMatchObject({ signedOut: true });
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
  });
});
