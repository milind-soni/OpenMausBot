// Grok Build through OpenMausBot's ACP runtime: the real engine process (bridge.ts) on a fake `@cursor/sdk`.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR, ensureDirs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { createLimitTakeover } from "../../host/limit-takeover.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { acpModelOption, acpVariantOption } from "../acp/config-options.ts";
import { AcpHost } from "../acp/host.ts";
import { credentialPath, grokBuildDirectory, pendingCredentialPath } from "./credentials.ts";
import { GROK_BUILD_SUPPORT, GrokBuildDriver, grokBuildPolicy, grokBuildSettings } from "./driver.ts";
import { PlanVerdicts } from "./plan.ts";

const FAKE_SDK = join(dirname(fileURLToPath(import.meta.url)), "../../testing/fake-cursor-sdk.ts");

let scratch: string;
let instance: ProviderInstance | undefined;
let recorder: EventRecorder | undefined;
const modelRequests: string[] = [];
/** Keys whose account is on the Free plan: api.cursor.com refuses them as Grok Build's servers do. */
const freeKeys = new Set<string>();
const PLAN_REFUSAL = "[plan_required] Cloud Agent is not available for free users. Please upgrade to Pro.";

beforeEach(() => {
  ensureDirs();
  scratch = mkdtempSync(join(tmpdir(), "omb-grok-build-"));
  process.env.OMB_GROK_BUILD_TEST_SDK = FAKE_SDK;
  modelRequests.length = 0;
  freeKeys.clear();
  vi.stubGlobal("fetch", async (url: string, init: { headers: Record<string, string> }) => {
    modelRequests.push(`${url} ${init.headers.Authorization?.slice(-4)}`);
    if (freeKeys.has(init.headers.Authorization?.replace(/^Bearer /, "") ?? "")) {
      return new Response(JSON.stringify({ error: { code: "plan_required", message: PLAN_REFUSAL } }), { status: 403 });
    }
    if (String(url).endsWith("/v1/me")) return new Response(JSON.stringify({ apiKeyName: "OpenMausBot", createdAt: "2026-12-01", userEmail: "paid@example.com" }), { status: 200 });
    return new Response(JSON.stringify({ items: [{ id: "auto", displayName: "Auto" }, { id: "composer-2.5", displayName: "Composer 2.5" }] }), { status: 200 });
  });
});

afterEach(async () => {
  recorder?.stop();
  await instance?.dispose();
  instance = undefined;
  recorder = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.OMB_GROK_BUILD_TEST_SDK;
  await removeTempDir(scratch);
});

const log = () => existsSync(join(scratch, "sdk.jsonl"))
  ? readFileSync(join(scratch, "sdk.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, any>)
  : [];

async function start(environment: Record<string, string> = {}, instanceId = `grok-build-${Math.random().toString(36).slice(2)}`) {
  instance = await GrokBuildDriver.create({
    instanceId,
    displayName: undefined,
    enabled: true,
    environment: {
      HOME: scratch,
      USERPROFILE: scratch,
      OPENMAUSBOT_PROBE_LOCAL_INJECT: "0",
      FAKE_GROK_BUILD_LOG: join(scratch, "sdk.jsonl"),
      ...environment,
    },
    config: GrokBuildDriver.decodeConfig({}),
  });
  recorder = recordEvents(instance.adapter);
  return instance;
}

const textOf = (turnId: string) => recorder!.events
  .flatMap((event) => event.turnId === turnId && event.type === "item.completed" && event.itemType === "assistant_text" ? [event.text] : []).join("");

async function turn(text: string, extra: Record<string, unknown> = {}) {
  const { turnId } = await instance!.adapter.sendTurn({ threadId: "thread-1", text, cwd: scratch, approvalMode: "full", model: "composer-2.5", ...extra });
  const done = await recorder!.until((event) => event.turnId === turnId && event.type === "turn.completed", 20_000);
  return { turnId, done };
}

describe("Grok Build policy", () => {
  it("runs Full access without the SDK's sandbox or reviewer, and every other level with them", () => {
    expect(grokBuildPolicy(true, "darwin")).toEqual({ sandbox: false, autoReview: false });
    expect(grokBuildPolicy(false, "linux")).toEqual({ sandbox: true, autoReview: true });
    expect(grokBuildPolicy(false, "win32")).toEqual({ sandbox: false, autoReview: true });
  });

  it("loads the person's and the project's Cursor settings only where the bot allows them", () => {
    expect(grokBuildSettings({}, false)).toEqual(["team", "mdm"]);
    expect(grokBuildSettings({ mcpFromUserConfig: true }, false)).toEqual(["team", "mdm", "user", "plugins"]);
    expect(grokBuildSettings({ mcpFromUserConfig: true }, true)).toEqual(["team", "mdm", "user", "plugins", "project"]);
    expect(grokBuildSettings({ mcpFromUserConfig: true, toolScope: { mode: "allow", tools: [] } as never }, true)).toEqual(["team", "mdm"]);
  });
});

describe("Grok Build engine", () => {
  it("controls this computer only on a Full access turn", async () => {
    await start();
    const localComputer = { command: "/cua-driver", args: ["mcp"], env: {}, platform: "linux" as const, scope: "local-computer" as const };
    for (const approvalMode of ["ask", "auto"] as const) {
      await expect(instance!.adapter.sendTurn({ threadId: `t-${approvalMode}`, text: "click", cwd: scratch, approvalMode, integrations: { localComputer } }))
        .rejects.toThrow(/interactive provider approvals/);
    }
    expect(log()).toEqual([]);
  });

  it("reports signed out without a key, and refuses a turn before starting an engine", async () => {
    await start();
    const snapshot = await instance!.snapshot();
    expect(snapshot).toMatchObject({ state: "available", authenticated: false });
    expect(instance!.adapter.capabilities.localComputerMcp).toBe("full-access");
    const { turnId } = await instance!.adapter.sendTurn({ threadId: "t", text: "hi", cwd: scratch, approvalMode: "full" });
    await recorder!.until((event) => event.turnId === turnId && event.type === "turn.completed");
    const error = recorder!.events.find((event) => event.turnId === turnId && event.type === "runtime.error");
    expect(error && "message" in error ? error.message : "").toMatch(/not signed in/);
    expect(log()).toEqual([]);
  });

  it("returns a prompt whose text holds line separators and a carriage return", async () => {
    // JSON.stringify leaves U+2028 and U+2029 raw. node:readline treats each as the end of a line,
    // so the frame never parses and the prompt does not finish.
    await start({ CURSOR_API_KEY: "key_from_settings_ab12", FAKE_GROK_BUILD_REPLY: "[{prompt}]" });
    const text = "before\u2028after\u2029end\ré";
    const { turnId, done } = await turn(text);
    expect(done).toMatchObject({ type: "turn.completed", ok: true });
    expect(textOf(turnId)).toContain(text);
    expect(log().find((entry) => entry.call === "send")).toMatchObject({ text: expect.stringContaining(text) });
  });

  it("runs a turn on CURSOR_API_KEY, which never reaches the engine's environment", async () => {
    await start({ CURSOR_API_KEY: "key_from_settings_ab12", FAKE_GROK_BUILD_TOOL: "shell" });
    expect(await instance!.snapshot()).toMatchObject({ authenticated: true, account: { method: "api-key" } });
    const { turnId, done } = await turn("Say hello.");
    expect(done).toMatchObject({ type: "turn.completed", ok: true });
    expect(textOf(turnId)).toBe("Hello from Grok Build");
    const create = log().find((entry) => entry.call === "create")!;
    expect(create).toMatchObject({ apiKey: true, keyEnd: "ab12", sandbox: false, autoReview: false, store: true, envKeys: [], subagentInherit: false });
    expect(log().find((entry) => entry.call === "send")).toMatchObject({ model: "composer-2.5", text: expect.stringContaining("Say hello.") });
    const tool = recorder!.events.find((event) => event.turnId === turnId && event.type === "item.started" && event.itemType === "tool");
    expect(tool).toMatchObject({ title: "echo hi" });
    expect(recorder!.events.some((event) => event.turnId === turnId && event.type === "content.delta" && event.streamKind === "reasoning_text")).toBe(true);
    const usage = recorder!.events.filter((event) => event.turnId === turnId && event.type === "thread.token-usage.updated");
    expect(usage).toContainEqual(expect.objectContaining({ input: 160, output: 30, cachedInput: 40 }));
    expect(usage).toContainEqual(expect.objectContaining({ contextTokens: 160 }));
  });

  it("reports a growing write as one tool and marks the completed compaction once", async () => {
    await start({ CURSOR_API_KEY: "key_from_settings_ab12", FAKE_GROK_BUILD_TOOL: "write" });
    const { turnId, done } = await turn("Write a note.");
    expect(done).toMatchObject({ ok: true });
    const events = recorder!.events.filter((event) => event.turnId === turnId);
    expect(events.filter((e) => e.type === "item.started" && e.itemType === "tool")).toHaveLength(1);
    expect(events.flatMap((e) => e.type === "turn.progress" && e.activity === "write" ? [e.bytes] : [])).toEqual([2, 5]);
    expect(events.filter((e) => e.type === "context.compacted")).toHaveLength(1);
    expect(textOf(turnId)).toBe("Hello from Grok Build");
  });

  it("resumes the same SDK agent on the next turn", async () => {
    await start({ CURSOR_API_KEY: "key_from_settings_ab12" });
    await turn("First.");
    const started = recorder!.events.find((event) => event.type === "session.started") as { sessionId: string } | undefined;
    expect(started?.sessionId).toMatch(/^agent-/);
    await instance!.adapter.stopAll();
    await instance!.adapter.sendTurn({ threadId: "thread-1", text: "Second.", cwd: scratch, approvalMode: "full", model: "composer-2.5", resumeCursor: started!.sessionId });
    await recorder!.until((event) => event.type === "turn.completed" && recorder!.events.filter((e) => e.type === "turn.completed").length === 2, 20_000);
    expect(log().filter((entry) => entry.call === "resume").map((entry) => entry.agentId)).toEqual([started!.sessionId]);
  });

  it("removes the built-in tools a bot excludes, on a new session and on a resumed one", async () => {
    await start({ CURSOR_API_KEY: "key_paid_account_p2p2" });
    const selection = { allow: ["native:*"], deny: ["native:generateImage", "native:task"] };
    await turn("First.", { toolScope: selection });
    expect(log().find((entry) => entry.call === "create")).toMatchObject({ disallowedTools: ["generateImage", "task"], tools: null, subagentInherit: true });

    const started = recorder!.events.find((event) => event.type === "session.started") as { sessionId: string } | undefined;
    await instance!.adapter.stopAll();
    await instance!.adapter.sendTurn({ threadId: "thread-1", text: "Second.", cwd: scratch, approvalMode: "full", model: "composer-2.5", resumeCursor: started!.sessionId, toolScope: selection });
    await recorder!.until((event) => event.type === "turn.completed" && recorder!.events.filter((e) => e.type === "turn.completed").length === 2, 20_000);
    expect(log().find((entry) => entry.call === "resume")).toMatchObject({ agentId: started!.sessionId, disallowedTools: ["generateImage", "task"], subagentInherit: true });
  });

  it("offers only the built-in tools an Allow list names, beside the servers the turn mounts", async () => {
    await start({ CURSOR_API_KEY: "key_paid_account_p2p2" });
    await turn("First.", { toolScope: { allow: ["native:read", "native:edit"] } });
    expect(log().find((entry) => entry.call === "create")).toMatchObject({ tools: ["read", "edit"], disallowedTools: null, mcpServers: [] });

    await turn("Second.", { threadId: "thread-2", toolScope: { allow: ["native:read", "mcp:agents:list_bots"] }, integrations: { agents: { command: "node", args: ["agents"], env: {} } } });
    expect(log().filter((entry) => entry.call === "create").at(-1)).toMatchObject({ tools: ["read", "mcp"], mcpServers: ["agents"] });

    await turn("Third.", { threadId: "thread-3", toolScope: { deny: ["native:*"] } });
    expect(log().filter((entry) => entry.call === "create").at(-1)).toMatchObject({ tools: [], disallowedTools: null, subagentInherit: true });
  });

  it("keeps a task's nested text and read call on the child transcript", async () => {
    await start({ CURSOR_API_KEY: "key_from_settings_ab12", FAKE_GROK_BUILD_TOOL: "task" });
    const { turnId, done } = await turn("Delegate.", { toolScope: { allow: ["native:read", "native:task"] } });
    expect(done).toMatchObject({ ok: true });
    expect(log().find((entry) => entry.call === "create")).toMatchObject({ tools: ["read", "task"], subagentInherit: true });
    const events = recorder!.events.filter((event) => event.turnId === turnId);
    const child = events.filter((event) => event.type.startsWith("subagent."));
    expect(child).toMatchObject([
      { type: "subagent.started", agentId: "task-1", parentItemId: "task-1", description: "Read the brief", prompt: "Summarize the brief", subagentType: "explore", model: "auto" },
      { type: "subagent.updated", agentId: "task-1", liveText: "Checking the file" },
      { type: "subagent.updated", agentId: "task-1", liveText: "", entries: [
        { kind: "text", text: "Checking the file" },
        { kind: "tool", itemId: "read-1", name: "read brief.md", input: expect.stringContaining("brief.md") },
      ] },
      { type: "subagent.updated", agentId: "task-1", entries: [
        { kind: "tool", itemId: "read-1", name: "read brief.md", ok: true, output: expect.stringContaining("draft") },
      ] },
      { type: "subagent.completed", agentId: "task-1", status: "done", output: "Brief reviewed" },
    ]);
    expect(events.filter((event) => "itemType" in event && event.itemType === "tool")).toMatchObject([
      { type: "item.started", itemId: "task-1", title: "Read the brief" },
      { type: "item.completed", itemId: "task-1", ok: true },
    ]);
    expect(textOf(turnId)).toBe("Hello from Grok Build");
    expect(events.flatMap((event) => event.type === "content.delta" ? [event.delta] : [])).toEqual([
      "Thinking it over. ", "Hello from Grok Build",
    ]);
  });

  it("continues streaming after a task handoff and completes the child immediately before the turn", async () => {
    await start({ CURSOR_API_KEY: "key_from_settings_ab12", FAKE_GROK_BUILD_TOOL: "background-task" });
    const { turnId, done } = await turn("Delegate.");
    expect(done).toMatchObject({ ok: true });
    const events = recorder!.events.filter((event) => event.turnId === turnId);
    const handoff = events.findIndex((event) => event.type === "item.completed" && event.itemId === "task-1");
    expect(handoff).toBeGreaterThan(-1);
    expect(events.slice(handoff + 1)).toContainEqual(expect.objectContaining({
      type: "subagent.updated", agentId: "task-1", liveText: "Background report",
    }));
    expect(events.filter((event) => event.type === "subagent.completed")).toHaveLength(1);
    expect(events.at(-2)).toMatchObject({ type: "subagent.completed", agentId: "task-1", status: "done", output: "Background report" });
    expect(textOf(turnId)).toBe("Hello from Grok Build");
  });

  it("closes a reset session in the shared bridge process, which holds its memory otherwise", async () => {
    await start({ CURSOR_API_KEY: "key_from_settings_ab12" });
    // Two threads share one bridge process: the same spawn contract, different folders (a host never holds two
    // threads' sessions in one folder).
    const second = join(scratch, "second");
    mkdirSync(second, { recursive: true });
    await turn("First.", { threadId: "thread-1" });
    await turn("Second.", { threadId: "thread-2", cwd: second });
    expect(log().filter((entry) => entry.call === "close")).toEqual([]);
    // A reset drops thread-1's session while thread-2's stays: the bridge must be told to close it, or the shared
    // process keeps the closed session's memory until it exits.
    await turn("Third.", { threadId: "thread-1", sessionReset: true });
    await recorder!.until(() => log().some((entry) => entry.call === "close"), 20_000);
    expect(log().filter((entry) => entry.call === "close")).toHaveLength(1);
  });

  it("restricted levels run with the SDK's sandbox and reviewer", async () => {
    await start({ CURSOR_API_KEY: "key_from_settings_ab12" });
    await turn("Check.", { approvalMode: "auto" });
    expect(log().find((entry) => entry.call === "create")).toMatchObject({ sandbox: process.platform !== "win32", autoReview: true, settingSources: ["team", "mdm"] });
  });

  it("shows the to-do list as a plan step", async () => {
    await start({ CURSOR_API_KEY: "key_from_settings_ab12", FAKE_GROK_BUILD_TOOL: "todos", OMB_ACP_PLAN_LINES: "1" });
    const { turnId } = await turn("Plan it.");
    expect(textOf(turnId)).toBe("Hello from Grok Build");
  });

  it("lands MCP tool images in chat unless the tool came from OpenMausBot's own browser mount", async () => {
    await start({ CURSOR_API_KEY: "key_from_settings_ab12", FAKE_GROK_BUILD_TOOL: "mcp-image" });
    const first = await turn("Capture it.", { threadId: "thread-custom" });
    expect(recorder!.events.filter((event) => event.turnId === first.turnId && event.type === "item.completed" && event.itemType === "assistant_image"))
      .toEqual([expect.objectContaining({ data: "iVBORw0KGgo=", fromTool: true })]);

    const second = await turn("Browse it.", { threadId: "thread-own-browser", integrations: { browser: { command: "node", args: ["browser"], env: {} } } });
    expect(second.done).toMatchObject({ type: "turn.completed", ok: true });
    expect(recorder!.events.some((event) => event.turnId === second.turnId && event.type === "item.completed" && event.itemType === "tool" && event.ok)).toBe(true);
    expect(recorder!.events.filter((event) => event.turnId === second.turnId && event.type === "item.completed" && event.itemType === "assistant_image"))
      .toEqual([]);
  });

  it("ends a failed run as an error the person can read", async () => {
    await start({ CURSOR_API_KEY: "key_from_settings_ab12", FAKE_GROK_BUILD_FAIL: "The model is overloaded." });
    const { turnId, done } = await turn("Try.");
    expect(done).toMatchObject({ ok: false });
    const error = recorder!.events.find((event) => event.turnId === turnId && event.type === "runtime.error");
    expect(error && "message" in error ? error.message : "").toMatch(/overloaded/);
  });

  it("stops a running turn with the SDK's cancel", async () => {
    await start({ CURSOR_API_KEY: "key_from_settings_ab12", FAKE_GROK_BUILD_GATE: join(scratch, "never"), FAKE_GROK_BUILD_TOOL: "background-task" });
    const { turnId } = await instance!.adapter.sendTurn({ threadId: "thread-1", text: "Long job.", cwd: scratch, approvalMode: "full" });
    await recorder!.until((event) => event.turnId === turnId && event.type === "content.delta" && event.streamKind === "assistant_text", 20_000);
    await instance!.adapter.interruptTurn("thread-1", turnId);
    await recorder!.until((event) => event.turnId === turnId && event.type === "turn.completed", 20_000);
    expect(log().some((entry) => entry.call === "cancel")).toBe(true);
    expect(recorder!.events.filter((event) => event.type === "subagent.completed")).toMatchObject([
      { agentId: "task-1", status: "failed" },
    ]);
  });

  it("steers a message the run takes into the running turn", async () => {
    const gate = join(scratch, "finish.gate");
    await start({ CURSOR_API_KEY: "key_from_settings_ab12", FAKE_GROK_BUILD_GATE: gate, FAKE_GROK_BUILD_STEER: "complete_delivered" });
    const { turnId } = await instance!.adapter.sendTurn({ threadId: "thread-1", text: "Long job.", cwd: scratch, approvalMode: "full" });
    await recorder!.until((event) => event.turnId === turnId && event.type === "content.delta" && event.streamKind === "assistant_text", 20_000);
    expect(instance!.adapter.capabilities.queueing).toBe(true);
    expect(await instance!.adapter.steer!("thread-1", "Use tables.")).toBe("steered");
    for (let tries = 0; !log().some((entry) => entry.call === "steer") && tries < 200; tries += 1) await new Promise((resolve) => setTimeout(resolve, 25));
    writeFileSync(gate, "go");
    const done = await recorder!.until((event) => event.turnId === turnId && event.type === "turn.completed", 20_000);
    expect(done).toMatchObject({ ok: true });
    expect(textOf(turnId)).toContain("(steered: Use tables.)");
    expect(log().filter((entry) => entry.call === "send")).toHaveLength(1);
  });

  it("runs a steer the run gave back as the next prompt in the same turn", async () => {
    const gate = join(scratch, "finish.gate");
    await start({ CURSOR_API_KEY: "key_from_settings_ab12", FAKE_GROK_BUILD_GATE: gate, FAKE_GROK_BUILD_STEER: "revert_to_followup", FAKE_GROK_BUILD_REPLY: "[{prompt}]" });
    const { turnId } = await instance!.adapter.sendTurn({ threadId: "thread-1", text: "Long job.", cwd: scratch, approvalMode: "full" });
    await recorder!.until((event) => event.turnId === turnId && event.type === "content.delta" && event.streamKind === "assistant_text", 20_000);
    expect(await instance!.adapter.steer!("thread-1", "Also the summary.")).toBe("steered");
    for (let tries = 0; !log().some((entry) => entry.call === "steer") && tries < 200; tries += 1) await new Promise((resolve) => setTimeout(resolve, 25));
    writeFileSync(gate, "go");
    const done = await recorder!.until((event) => event.turnId === turnId && event.type === "turn.completed", 20_000);
    expect(done).toMatchObject({ ok: true });
    expect(log().filter((entry) => entry.call === "send").map((entry) => entry.text)).toEqual([expect.stringContaining("Long job."), "Also the summary."]);
    expect(textOf(turnId)).toContain("[Also the summary.]");
  });

  it("compacts a kept session with the SDK's summarize and reports an automatic summary", async () => {
    await start({ CURSOR_API_KEY: "key_from_settings_ab12", FAKE_GROK_BUILD_AUTO_SUMMARY: "1" });
    expect(instance!.adapter.capabilities.nativeCompaction).toBe(true);
    const { turnId } = await turn("keep this");
    expect(recorder!.events.filter((event) => event.turnId === turnId && event.type === "context.compacted")).toHaveLength(1);
    const started = recorder!.events.find((event) => event.turnId === turnId && event.type === "session.started");
    const session = started && "sessionId" in started && typeof started.sessionId === "string" ? started.sessionId : "";
    await expect(instance!.adapter.compactSession!("thread-1", { session })).resolves.toMatchObject({ ok: true });
    expect(log().some((entry) => entry.call === "summarize")).toBe(true);
  });

  it("cancels a summary that is still starting and does not report it as compacted", async () => {
    const gate = join(scratch, "summarize.gate");
    await start({ CURSOR_API_KEY: "key_from_settings_ab12", FAKE_GROK_BUILD_SUMMARIZE_GATE: gate });
    const { turnId } = await turn("keep this");
    const started = recorder!.events.find((event) => event.turnId === turnId && event.type === "session.started");
    const session = started && "sessionId" in started && typeof started.sessionId === "string" ? started.sessionId : "";
    const abort = new AbortController();
    const pending = instance!.adapter.compactSession!("thread-1", { session, signal: abort.signal });
    await expect.poll(() => log().some((entry) => entry.call === "summarize")).toBe(true);
    abort.abort();
    writeFileSync(gate, "go");
    await expect(pending).resolves.toMatchObject({ ok: false });
    expect(log().some((entry) => entry.call === "cancel")).toBe(true);
  });

  it("does not treat a cancelled summarize reply as a successful compact", async () => {
    await start({ CURSOR_API_KEY: "key_from_settings_ab12", FAKE_GROK_BUILD_SUMMARIZE_CANCELLED: "1" });
    const { turnId } = await turn("keep this");
    const started = recorder!.events.find((event) => event.turnId === turnId && event.type === "session.started");
    const session = started && "sessionId" in started && typeof started.sessionId === "string" ? started.sessionId : "";
    await expect(instance!.adapter.compactSession!("thread-1", { session })).resolves.toMatchObject({ ok: false });
  });

  it("keeps a shared Grok Build process while another thread is compacting", async () => {
    const previous = process.env.OMB_ACP_SHARED_RECYCLE_MS;
    process.env.OMB_ACP_SHARED_RECYCLE_MS = "200";
    const gate = join(scratch, "summarize.gate");
    const turnGate = join(scratch, "turn.gate");
    const firstCwd = join(scratch, "thread-1");
    const secondCwd = join(scratch, "thread-2");
    mkdirSync(firstCwd);
    mkdirSync(secondCwd);
    const pidDuring = async (threadId: string, cwd: string, text: string, extra: Record<string, unknown> = {}) => {
      try { unlinkSync(turnGate); } catch {}
      const sent = instance!.adapter.sendTurn({ threadId, text, cwd, approvalMode: "full", model: "composer-2.5", ...extra });
      await expect.poll(() => instance!.adapter.enginePid?.(threadId)).toBeGreaterThan(0);
      const pid = instance!.adapter.enginePid!(threadId);
      writeFileSync(turnGate, "go");
      const { turnId } = await sent;
      await recorder!.until((event) => event.turnId === turnId && event.type === "turn.completed", 20_000);
      return { turnId, pid };
    };
    try {
      await start({ CURSOR_API_KEY: "key_from_settings_ab12", FAKE_GROK_BUILD_GATE: turnGate, FAKE_GROK_BUILD_SUMMARIZE_GATE: gate });
      const first = await pidDuring("thread-1", firstCwd, "keep this");
      const other = await pidDuring("thread-2", secondCwd, "other");
      expect(other.pid).toBe(first.pid);
      const started = recorder!.events.find((event) => event.threadId === "thread-2" && event.type === "session.started");
      const session = started && "sessionId" in started && typeof started.sessionId === "string" ? started.sessionId : "";
      const pending = instance!.adapter.compactSession!("thread-2", { session });
      await expect.poll(() => log().some((entry) => entry.call === "summarize")).toBe(true);
      await pidDuring("thread-1", firstCwd, "again", { sessionReset: true });
      await new Promise((resolve) => setTimeout(resolve, 600));
      writeFileSync(gate, "go");
      await expect(pending).resolves.toMatchObject({ ok: true });
    } finally {
      if (previous === undefined) delete process.env.OMB_ACP_SHARED_RECYCLE_MS;
      else process.env.OMB_ACP_SHARED_RECYCLE_MS = previous;
    }
  });

  it("retires a timed-out compact without stopping the other session on a shared process", async () => {
    const previousTimeout = process.env.OMB_ACP_COMPACT_TIMEOUT_MS;
    const previousCancel = process.env.OMB_ACP_COMPACT_CANCEL_MS;
    process.env.OMB_ACP_COMPACT_TIMEOUT_MS = "200";
    process.env.OMB_ACP_COMPACT_CANCEL_MS = "150";
    const gate = join(scratch, "summarize.gate");
    const turnGate = join(scratch, "turn.gate");
    const firstCwd = join(scratch, "thread-1");
    const secondCwd = join(scratch, "thread-2");
    mkdirSync(firstCwd);
    mkdirSync(secondCwd);
    const pidDuring = async (threadId: string, cwd: string, text: string) => {
      try { unlinkSync(turnGate); } catch {}
      const sent = instance!.adapter.sendTurn({ threadId, text, cwd, approvalMode: "full", model: "composer-2.5" });
      await expect.poll(() => instance!.adapter.enginePid?.(threadId)).toBeGreaterThan(0);
      const pid = instance!.adapter.enginePid!(threadId);
      writeFileSync(turnGate, "go");
      const { turnId } = await sent;
      await recorder!.until((event) => event.turnId === turnId && event.type === "turn.completed", 20_000);
      return { turnId, pid };
    };
    try {
      await start({ CURSOR_API_KEY: "key_from_settings_ab12", FAKE_GROK_BUILD_GATE: turnGate, FAKE_GROK_BUILD_SUMMARIZE_GATE: gate });
      const first = await pidDuring("thread-1", firstCwd, "keep this");
      const other = await pidDuring("thread-2", secondCwd, "other");
      expect(other.pid).toBe(first.pid);
      const started = recorder!.events.find((event) => event.threadId === "thread-2" && event.type === "session.started");
      const session = started && "sessionId" in started && typeof started.sessionId === "string" ? started.sessionId : "";
      await expect(instance!.adapter.compactSession!("thread-2", { session })).resolves.toMatchObject({ ok: false });
      const again = await pidDuring("thread-1", firstCwd, "again");
      expect(again.pid).toBe(first.pid);
    } finally {
      if (previousTimeout === undefined) delete process.env.OMB_ACP_COMPACT_TIMEOUT_MS;
      else process.env.OMB_ACP_COMPACT_TIMEOUT_MS = previousTimeout;
      if (previousCancel === undefined) delete process.env.OMB_ACP_COMPACT_CANCEL_MS;
      else process.env.OMB_ACP_COMPACT_CANCEL_MS = previousCancel;
    }
  });

  it("lists the account's models with the key the engine uses", async () => {
    await start({ CURSOR_API_KEY: "key_from_settings_ab12" });
    await instance!.refreshModels?.();
    expect(instance!.models.options.map((option) => option.id)).toEqual(["auto", "composer-2.5"]);
    expect(modelRequests.at(-1)).toBe("https://api.cursor.com/v1/models ab12");
  });
});

describe("Grok Build run failures on a paid account", () => {
  const excluded = "Claude Opus 5.6 is not included in your weekly usage. Buy credits or switch to a Grok model to continue.";
  const model = "claude-opus-5.6";

  it.each([
    [401, { code: "plan_required", message: PLAN_REFUSAL }, false, undefined],
    [402, { message: PLAN_REFUSAL }, true, undefined],
    [403, { message: PLAN_REFUSAL }, false, "api-key"],
    [403, { code: "PRO_USER_ONLY", message: excluded }, true, undefined],
    [429, { message: "Prepaid balance exhausted" }, true, undefined],
  ] as const)("updates the cached plan after a model list answers HTTP %i with %j", async (status, error, authenticated, paidPlanRequired) => {
    const engine = await start({ CURSOR_API_KEY: "key_paid_account_p2p2" });
    await engine.startupModelRefresh;
    expect((await engine.snapshot()).authenticated).toBe(true);
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error }), { status }));
    vi.stubGlobal("fetch", fetch);
    await engine.refreshModels!();
    const snapshot = await engine.snapshot();
    expect(snapshot.authenticated).toBe(authenticated);
    expect(snapshot.paidPlanRequired).toBe(paidPlanRequired);
    expect(fetch).toHaveBeenCalledExactlyOnceWith("https://api.cursor.com/v1/models", expect.anything());
  });

  it.each([
    ["", excluded, "auth_required", "credits", /weekly subscription usage.*requires prepaid credits.*Grok or Composer/],
    ["USAGE_PRICING_REQUIRED", excluded, "auth_required", "credits", /requires prepaid credits/],
    ["PRO_USER_ONLY", excluded, "auth_required", "credits", /requires prepaid credits/],
    ["MODEL_BLOCKED", excluded, "rpc_error", undefined, /choose another model/],
    ["", "Your prepaid balance is used up...", "auth_required", "credits", /out of credits/],
    ["INSUFFICIENT_FUNDS", "Payment needed", "auth_required", "credits", /out of credits/],
    ["PRO_USER_USAGE_LIMIT", "Weekly usage reached. retry-after: 600", "quota", "engine", /usage limit/],
    ["RATE_LIMITED", PLAN_REFUSAL, "rpc_error", undefined, /hit a rate limit/],
    ["BAD_API_KEY", PLAN_REFUSAL, "auth_required", undefined, /refused this sign-in/],
    ["plan_required", "Corrupt local agent checkpoint: " + PLAN_REFUSAL, "rpc_error", undefined, /new session/],
    ["CUSTOM_MESSAGE", "Not available for free users", "rpc_error", undefined, /Not available for free users/],
  ] as const)("keeps the paid verdict for %s %s", async (code, message, stopReason, limit, wording) => {
    const key = "key_paid_account_p2p2";
    const engine = await start({ CURSOR_API_KEY: key, FAKE_GROK_BUILD_FAIL: message, FAKE_GROK_BUILD_FAIL_CODE: code });
    await engine.startupModelRefresh;
    expect(await engine.snapshot()).toMatchObject({ authenticated: true });
    const forget = vi.spyOn(PlanVerdicts.prototype, "forget");
    modelRequests.length = 0;
    const { turnId, done } = await turn("Try.", { model });
    expect(done).toMatchObject({ ok: false, stopReason });
    const error = recorder!.events.find((event) => event.turnId === turnId && event.type === "runtime.error");
    if (error?.type !== "runtime.error") throw new Error("Missing run failure");
    expect(error.message).toMatch(wording);
    expect(error.limit).toBe(limit);
    expect(error.limitModels).toEqual(limit === "credits" ? [model] : undefined);
    if (limit === "engine") {
      expect(error.text?.key).toMatch(/^chat\.notice\.usageLimit.*Resets$/);
      expect(error.limitResetsAt).toBeGreaterThan(Date.now());
    }
    if (limit === "credits") {
      expect(error.setup).toBe(true);
      const takeover = createLimitTakeover({
        file: join(scratch, "notices.json"), engines: () => [], configs: () => ({}), context: {},
        blockedUntil: () => null, chosen: () => [], engineName: (id) => id, tell: () => {}, record: () => {},
      });
      const instanceId = engine.instanceId;
      for (const event of recorder!.events) takeover.noteRuntimeEvent("fixture", { instanceId, model }, event);
      expect(takeover.stillSignedOut(instanceId)).toBe(false);
      expect(takeover.modelHeld({ instanceId, model })).toMatchObject({ scope: "credits" });
      expect(takeover.modelHeld({ instanceId, model: "grok-4.7" })).toBeNull();
      expect(takeover.modelHeld({ instanceId, model: "composer-2.5" })).toBeNull();
    }
    expect(forget).not.toHaveBeenCalled();
    const snapshot = await engine.snapshot();
    expect(snapshot.authenticated).toBe(true);
    expect(snapshot.paidPlanRequired).toBeUndefined();
    expect(modelRequests.some((request) => request.includes("/v1/me"))).toBe(false);
  });
});

describe("Grok Build sign-in", () => {
  it.each([
    { busy: 1, busyRm: 0, attempts: 2, rmAttempts: 0, status: 0 },
    { busy: 10, busyRm: 0, attempts: 6, rmAttempts: 1, status: 1 },
    { busy: 10, busyRm: 2, attempts: 6, rmAttempts: 3, status: 1 },
  ])("skips chmod on Windows and cleans up the staged key after $busy busy renames and $busyRm busy removes", ({ busy, busyRm, attempts, rmAttempts, status }) => {
    const directory = join(scratch, "login");
    const login = spawnSync(process.execPath, [join(import.meta.dirname, "bridge.ts"), "login", "--sdk-module", FAKE_SDK], {
      encoding: "utf8",
      timeout: 10_000,
      env: {
        ...process.env,
        OMB_GROK_BUILD_DIR: directory,
        FAKE_GROK_BUILD_LOG: join(scratch, "sdk.jsonl"),
        FAKE_GROK_BUILD_LOGIN_MS: "0",
        FAKE_GROK_BUILD_LOGIN_WIN32_BUSY: String(busy),
        ...(busyRm ? { FAKE_GROK_BUILD_LOGIN_WIN32_RM_BUSY: String(busyRm) } : {}),
      },
    });
    expect(login.status, login.stderr).toBe(status);
    expect(log().filter((entry) => entry.call === "rename")).toHaveLength(attempts);
    expect(log().filter((entry) => entry.call === "rm")).toHaveLength(rmAttempts);
    expect(readdirSync(directory)).toEqual(status === 0 ? ["pending.json"] : []);
    if (status !== 0) expect(login.stderr).toContain("pending file busy");
  });

  it("signs in with the SDK's login, keeps the key in this instance's private folder, and signs out", async () => {
    const instanceId = "grok-build-sign-in";
    await start({}, instanceId);
    expect(instance!.authenticationMethod).toBeUndefined();
    const started = await instance!.startAuthentication!();
    expect(started.phase).toBe("waiting");
    expect(started.authorizationUrl).toMatch(/^https:\/\/cursor\.com\/loginDeepControl\?challenge=/);
    expect(started.userCode).toBeUndefined();
    let status = await instance!.getAuthentication!(started.flowId!);
    for (let tries = 0; status.phase === "waiting" && tries < 400; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      status = await instance!.getAuthentication!(started.flowId!);
    }
    expect(status.phase).toBe("succeeded");
    expect(JSON.stringify(status)).not.toContain("key_fake_minted");
    const directory = grokBuildDirectory(instanceId, DATA_DIR);
    expect(existsSync(credentialPath(directory))).toBe(true);
    expect(existsSync(pendingCredentialPath(directory))).toBe(false);
    if (process.platform !== "win32") expect(statSync(credentialPath(directory)).mode & 0o777).toBe(0o600);
    expect(log().find((entry) => entry.call === "login")).toMatchObject({ openBrowser: false, apiKeyName: "OpenMausBot", store: true });
    expect(await instance!.snapshot()).toMatchObject({ authenticated: true, account: { method: "login", email: "person@example.com" } });

    await instance!.signOut!();
    expect(existsSync(credentialPath(directory))).toBe(false);
    expect(await instance!.snapshot()).toMatchObject({ authenticated: false });
  });

  it("keeps nothing from a sign-in cancelled before it finished", async () => {
    const instanceId = "grok-build-cancel";
    await start({ FAKE_GROK_BUILD_LOGIN_MS: "60000" }, instanceId);
    const started = await instance!.startAuthentication!();
    await instance!.cancelAuthentication!();
    expect((await instance!.getAuthentication!(started.flowId!)).phase).toBe("cancelled");
    const directory = grokBuildDirectory(instanceId, DATA_DIR);
    expect(existsSync(credentialPath(directory))).toBe(false);
    expect(existsSync(pendingCredentialPath(directory))).toBe(false);
  });

  it("an expired stored key is not a sign-in", async () => {
    const instanceId = "grok-build-expired";
    const directory = grokBuildDirectory(instanceId, DATA_DIR);
    mkdirSync(directory, { recursive: true });
    writeFileSync(credentialPath(directory), JSON.stringify({ version: 1, apiKey: "key_old", apiKeyExpiresAtMs: Date.now() - 1_000, backendUrl: "x", createdAtMs: 1 }));
    await start({}, instanceId);
    expect(await instance!.snapshot()).toMatchObject({ authenticated: false });
  });
});

describe("Grok Build on an account without a paid plan", () => {
  it("says the account needs a paid plan instead of signed in, keeps the account, and names a key set on the server", async () => {
    freeKeys.add("key_free_account_f1f1");
    await start({ CURSOR_API_KEY: "key_free_account_f1f1" });
    expect(await instance!.snapshot()).toMatchObject({
      state: "available", authenticated: false, paidPlanRequired: "api-key", account: { method: "api-key" },
      authenticationUnavailableReason: "Grok Build needs a paid plan. Upgrade the account that owns CURSOR_API_KEY or use a key from a paid account.",
    });
    expect(modelRequests.every((request) => request.endsWith(" f1f1"))).toBe(true);
  });

  it("stays signed in on a paid plan, and asks the account again only after a while", async () => {
    await start({ CURSOR_API_KEY: "key_paid_account_p2p2" });
    expect(await instance!.snapshot()).toMatchObject({ authenticated: true, account: { method: "api-key" } });
    const asked = modelRequests.length;
    await instance!.snapshot();
    await instance!.snapshot();
    expect(modelRequests).toHaveLength(asked);
  });

  it("ends a sign-in to a Free account saying it needs a paid plan, not connected, and keeps the sign-in to sign out of", async () => {
    freeKeys.add("key_fake_minted_9z9z");
    const instanceId = "grok-build-free-sign-in";
    await start({}, instanceId);
    const started = await instance!.startAuthentication!();
    let status = await instance!.getAuthentication!(started.flowId!);
    for (let tries = 0; status.phase === "waiting" && tries < 400; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      status = await instance!.getAuthentication!(started.flowId!);
    }
    expect(status).toMatchObject({ phase: "failed", reason: "plan_required", message: "Grok Build needs a paid plan. Upgrade this account or sign in with a different one." });
    expect(JSON.stringify(status)).not.toContain("key_fake_minted");
    expect(await instance!.snapshot()).toMatchObject({ authenticated: false, paidPlanRequired: "login" });
    await instance!.signOut!();
    expect(await instance!.snapshot()).toMatchObject({ authenticated: false });
    expect((await instance!.snapshot()).paidPlanRequired).toBeUndefined();
  });

  it("ends a turn the account's plan refuses as an account error in plain words, so the bot's backup takes over", async () => {
    await start({ CURSOR_API_KEY: "key_downgraded_d3d3", FAKE_GROK_BUILD_FAIL: PLAN_REFUSAL, FAKE_GROK_BUILD_FAIL_CODE: "plan_required" });
    expect(await instance!.snapshot()).toMatchObject({ authenticated: true });
    freeKeys.add("key_downgraded_d3d3");
    const { turnId, done } = await turn("Try.");
    expect(done).toMatchObject({ ok: false, stopReason: "auth_required" });
    const error = recorder!.events.find((event) => event.turnId === turnId && event.type === "runtime.error");
    expect(error).toMatchObject({ message: "Grok Build needs a paid plan. Upgrade this account or sign in with a different one.", setup: true, accountRefused: true, text: { key: "chat.notice.grokBuildPaidPlan" } });
    expect(await instance!.snapshot()).toMatchObject({ authenticated: false, paidPlanRequired: "api-key" });
  });

  it.each([["PRO_USER_ONLY"], ["FREE_TIER_UPGRADE_REQUIRED"]])("treats the run error %s as the same refusal", async (code) => {
    await start({ CURSOR_API_KEY: "key_paid_account_p2p2", FAKE_GROK_BUILD_FAIL: "Not available on your plan.", FAKE_GROK_BUILD_FAIL_CODE: code });
    const { turnId, done } = await turn("Try.");
    expect(done).toMatchObject({ ok: false, stopReason: "auth_required" });
    expect(recorder!.events.find((event) => event.turnId === turnId && event.type === "runtime.error")).toMatchObject({ text: { key: "chat.notice.grokBuildPaidPlan" } });
  });
});

describe("Grok Build ACP model controls", () => {
  const models = [
    { id: "effort", displayName: "Effort", parameters: [{ id: "reasoning_effort", values: [{ value: "low" }, { value: "high" }] }] },
    { id: "auto-smart", displayName: "Router", parameters: [
      { id: "optimize_for", values: [{ value: "cost" }, { value: "balanced" }, { value: "intelligence" }] },
    ] },
    { id: "plus", displayName: "Plus", variants: [{ params: [{ id: "context", value: "256k" }] }] },
    { id: "multi", displayName: "Multi", variants: [
      { params: [{ id: "context", value: "256k" }, { id: "reasoning_effort", value: "low" }], isDefault: true },
      { params: [{ id: "context", value: "1m" }, { id: "reasoning_effort", value: "high" }], isMaxMode: true },
    ] },
  ];
  const environment = { CURSOR_API_KEY: "key_test_only_ab12", FAKE_GROK_BUILD_MODELS: JSON.stringify(models) };
  const choices = [{ id: "low", label: "Low" }, { id: "high", label: "High" }];

  it("returns the complete live config on new, load, and both setters", async () => {
    const child = spawn(process.execPath, [
      "--experimental-strip-types", join(import.meta.dirname, "bridge.ts"), "--sdk-module", FAKE_SDK, "--model", "effort",
    ], { env: { PATH: process.env.PATH, HOME: scratch, USERPROFILE: scratch, FAKE_GROK_BUILD_MODELS: environment.FAKE_GROK_BUILD_MODELS } });
    const closed = once(child, "close");
    const host = new AcpHost(child, null, { source: "grokBuild.acp", logMessage: () => null, unrouted() {} });
    const request = (method: string, params: object) => host.request(null, method, params, 5_000);
    const check = (reply: unknown, model: string, mode: string, variant?: string, hasChoices = variant !== undefined) => {
      expect(acpModelOption(reply)).toEqual({
        configId: "model", currentValue: model, options: models.map(({ id, displayName }) => ({ id, label: displayName })),
      });
      expect(reply).toMatchObject({ configOptions: [
        { id: "model", category: "model", type: "select" },
        { id: "mode", category: "mode", type: "select", currentValue: mode, options: [
          { value: "agent", name: "Agent" }, { value: "plan", name: "Plan" },
        ] },
        ...(hasChoices ? [{ id: "reasoning_effort", category: "thought_level", type: "select" }] : []),
      ] });
      expect(acpVariantOption(reply)).toEqual(hasChoices
        ? { configId: "reasoning_effort", options: choices, ...(variant ? { currentValue: variant } : {}) }
        : undefined);
    };
    try {
      expect(await request("initialize", {})).toMatchObject({
        protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
      });
      await request("authenticate", { _meta: { apiKey: environment.CURSOR_API_KEY } });
      const created = await request("session/new", { cwd: scratch, mcpServers: [] });
      const { sessionId } = created;
      check(created, "effort", "agent", undefined, true);
      const set = (configId: string, value: string) => request("session/set_config_option", { sessionId, configId, value });
      check(await set("reasoning_effort", "high"), "effort", "agent", "high");
      check(await set("mode", "plan"), "effort", "plan", "high");
      await expect(set("context", "1m")).rejects.toMatchObject({ code: -32602 });
      check(await request("session/load", { sessionId, cwd: scratch, mcpServers: [] }), "effort", "plan", "high");
      check(await request("session/set_model", { sessionId, modelId: "plus" }), "plus", "plan");
      check(await set("model", "effort"), "effort", "plan", undefined, true);
      check(await set("model", "plus"), "plus", "plan");
    } finally {
      child.stdin.end();
      expect(await closed).toEqual([0, null]);
    }
  });

  it("switches models and variants in process and forwards explicit Router preferences and Max mode", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ items: models }));
    const engine = await start(environment);
    await engine.refreshModels?.();
    expect(engine.adapter.capabilities.modelVariants).toBe(true);
    expect(engine.models.options.find((model) => model.id === "effort")?.variants).toEqual(choices);
    for (const selection of [
      { model: "auto-smart" },
      { model: "auto-smart", variant: "cost" },
      { model: "auto-smart", variant: "intelligence" },
      { model: "effort", effort: "high" },
      { model: "effort", effort: "high", variant: "low" },
      { model: "multi", variant: "context=1m,reasoning_effort=high" },
      { model: "plus" },
    ]) {
      const { done } = await turn("Go.", selection);
      expect(done).toMatchObject({ ok: true });
    }
    expect(log().filter((entry) => entry.call === "create" || entry.call === "resume")).toHaveLength(1);
    expect(log().find((entry) => entry.call === "create")?.params).toEqual([{ id: "optimize_for", value: "balanced" }]);
    const sends = log().filter((entry) => entry.call === "send");
    expect(new Set(sends.map((entry) => entry.agentId)).size).toBe(1);
    expect(sends.map(({ model, params, maxMode }) => [model, params, maxMode])).toEqual([
      ["auto-smart", [{ id: "optimize_for", value: "balanced" }], undefined],
      ["auto-smart", [{ id: "optimize_for", value: "cost" }], undefined],
      ["auto-smart", [{ id: "optimize_for", value: "intelligence" }], undefined],
      ["effort", [{ id: "reasoning_effort", value: "high" }], undefined],
      ["effort", [{ id: "reasoning_effort", value: "low" }], undefined],
      ["multi", [{ id: "context", value: "1m" }, { id: "reasoning_effort", value: "high" }], true],
      ["plus", [{ id: "context", value: "256k" }], undefined],
    ]);
    expect(recorder!.events).toContainEqual(expect.objectContaining({
      type: "session.model-variants", model: "effort", variants: { options: choices, currentValue: "high" },
    }));
  });

  it("maps legacy effort only to a choice advertised by the live session when discovery missed the model", async () => {
    await start(environment);
    expect((await turn("Go.", { model: "effort", effort: "low" })).done).toMatchObject({ ok: true });
    expect((await turn("Go.", { model: "effort", effort: "high" })).done).toMatchObject({ ok: true });
    expect((await turn("Go.", { model: "plus", effort: "high" })).done).toMatchObject({ ok: true });
    expect(log().filter((entry) => entry.call === "send").map((entry) => entry.params)).toEqual([
      [{ id: "reasoning_effort", value: "low" }], [{ id: "reasoning_effort", value: "high" }], [{ id: "context", value: "256k" }],
    ]);
  });

  it("applies Router preferences and switched background models cleanly without stale config options", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ items: models }));
    const engine = await start(environment);
    await engine.refreshModels?.();
    await expect(engine.generateMemoryText!("Summarize.", { model: "auto-smart", variant: "intelligence", requireModel: true }))
      .resolves.toBe("Hello from Grok Build");
    await expect(engine.generateMemoryText!("Summarize.", { model: "effort", variant: "low", requireModel: true }))
      .resolves.toBe("Hello from Grok Build");
    await expect(engine.generateMemoryText!("Summarize.", { model: "plus", effort: "high" }))
      .resolves.toBe("Hello from Grok Build");
    expect(log().filter((entry) => entry.call === "send").map(({ model, params }) => [model, params])).toEqual([
      ["auto-smart", [{ id: "optimize_for", value: "intelligence" }]],
      ["effort", [{ id: "reasoning_effort", value: "low" }]],
      ["plus", [{ id: "context", value: "256k" }]],
    ]);
  });

  it("restores saved variants and fills only missing manifest context windows", () => {
    const saved = { default: "grok-4.7", options: [{ id: "grok-4.7", label: "Grok", variants: choices }] };
    const restore = GROK_BUILD_SUPPORT.restoreModelCatalog!;
    expect(restore(saved).options[0]).toEqual({ ...saved.options[0], contextWindow: 500_000 });
    const live = { ...saved, options: [{ ...saved.options[0], contextWindow: 256_000 }] };
    expect(restore(live)).toEqual(live);
  });
});
