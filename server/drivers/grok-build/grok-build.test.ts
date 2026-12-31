// Grok Build through OpenMausBot's ACP runtime: the real engine process (bridge.ts) on a fake `@cursor/sdk`.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR, ensureDirs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { createLimitTakeover } from "../../host/limit-takeover.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { credentialPath, grokBuildDirectory, pendingCredentialPath } from "./credentials.ts";
import { GrokBuildDriver, grokBuildPolicy, grokBuildSettings } from "./driver.ts";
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
    expect(create).toMatchObject({ apiKey: true, keyEnd: "ab12", sandbox: false, autoReview: false, store: true, envKeys: [] });
    expect(log().find((entry) => entry.call === "send")).toMatchObject({ model: "composer-2.5", text: expect.stringContaining("Say hello.") });
    const tool = recorder!.events.find((event) => event.turnId === turnId && event.type === "item.started" && event.itemType === "tool");
    expect(tool).toMatchObject({ title: "echo hi" });
    expect(recorder!.events.some((event) => event.turnId === turnId && event.type === "content.delta" && event.streamKind === "reasoning_text")).toBe(true);
    const usage = recorder!.events.filter((event) => event.turnId === turnId && event.type === "thread.token-usage.updated");
    expect(usage).toContainEqual(expect.objectContaining({ input: 160, output: 30, cachedInput: 40 }));
    expect(usage).toContainEqual(expect.objectContaining({ contextTokens: 160 }));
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
    expect(log().find((entry) => entry.call === "create")).toMatchObject({ disallowedTools: ["generateImage", "task"], tools: null });

    const started = recorder!.events.find((event) => event.type === "session.started") as { sessionId: string } | undefined;
    await instance!.adapter.stopAll();
    await instance!.adapter.sendTurn({ threadId: "thread-1", text: "Second.", cwd: scratch, approvalMode: "full", model: "composer-2.5", resumeCursor: started!.sessionId, toolScope: selection });
    await recorder!.until((event) => event.type === "turn.completed" && recorder!.events.filter((e) => e.type === "turn.completed").length === 2, 20_000);
    expect(log().find((entry) => entry.call === "resume")).toMatchObject({ agentId: started!.sessionId, disallowedTools: ["generateImage", "task"] });
  });

  it("offers only the built-in tools an Allow list names, beside the servers the turn mounts", async () => {
    await start({ CURSOR_API_KEY: "key_paid_account_p2p2" });
    await turn("First.", { toolScope: { allow: ["native:read", "native:edit"] } });
    expect(log().find((entry) => entry.call === "create")).toMatchObject({ tools: ["read", "edit"], disallowedTools: null, mcpServers: [] });

    await turn("Second.", { threadId: "thread-2", toolScope: { allow: ["native:read", "mcp:agents:list_bots"] }, integrations: { agents: { command: "node", args: ["agents"], env: {} } } });
    expect(log().filter((entry) => entry.call === "create").at(-1)).toMatchObject({ tools: ["read", "mcp"], mcpServers: ["agents"] });

    await turn("Third.", { threadId: "thread-3", toolScope: { deny: ["native:*"] } });
    expect(log().filter((entry) => entry.call === "create").at(-1)).toMatchObject({ tools: [], disallowedTools: null });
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
    await start({ CURSOR_API_KEY: "key_from_settings_ab12", FAKE_GROK_BUILD_GATE: join(scratch, "never") });
    const { turnId } = await instance!.adapter.sendTurn({ threadId: "thread-1", text: "Long job.", cwd: scratch, approvalMode: "full" });
    await recorder!.until((event) => event.turnId === turnId && event.type === "content.delta" && event.streamKind === "assistant_text", 20_000);
    await instance!.adapter.interruptTurn("thread-1", turnId);
    await recorder!.until((event) => event.turnId === turnId && event.type === "turn.completed", 20_000);
    expect(log().some((entry) => entry.call === "cancel")).toBe(true);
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
    expect(error).toMatchObject({ message: "Grok Build needs a paid plan. Upgrade this account or sign in with a different one.", setup: true, text: { key: "chat.notice.grokBuildPaidPlan" } });
    expect(await instance!.snapshot()).toMatchObject({ authenticated: false, paidPlanRequired: "api-key" });
  });

  it.each([["PRO_USER_ONLY"], ["FREE_TIER_UPGRADE_REQUIRED"]])("treats the run error %s as the same refusal", async (code) => {
    await start({ CURSOR_API_KEY: "key_paid_account_p2p2", FAKE_GROK_BUILD_FAIL: "Not available on your plan.", FAKE_GROK_BUILD_FAIL_CODE: code });
    const { turnId, done } = await turn("Try.");
    expect(done).toMatchObject({ ok: false, stopReason: "auth_required" });
    expect(recorder!.events.find((event) => event.turnId === turnId && event.type === "runtime.error")).toMatchObject({ text: { key: "chat.notice.grokBuildPaidPlan" } });
  });
});
