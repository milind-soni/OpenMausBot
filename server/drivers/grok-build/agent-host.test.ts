import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JsonlLocalAgentStore, type AgentOptions, type LocalAgentStore, type ModelListItem, type Run, type RunResult, type SDKAgent, type SendOptions, type SteerAckOutcome } from "@cursor/sdk";

import type { ToolScope } from "../../../shared/tool-scope.ts";
import { ensureDirs } from "../../config.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { acpVariantOption } from "../acp/config-options.ts";
import { AgentHost, BridgeError, type GrokBuildSdk, type Notify } from "./agent-host.ts";
import { createIsolatedAgentStore } from "./agent-store.ts";
import { grokBuildToolOptions } from "./driver.ts";

const PLUS_CATALOG: ModelListItem[] = [
  {
    id: "grok-4.7",
    displayName: "Grok 4.7",
    variants: [{ displayName: "Grok 4.7", isDefault: true, params: [{ id: "context", value: "256k" }, { id: "reasoning_effort", value: "medium" }, { id: "fast", value: "false" }] }],
  },
  {
    id: "composer-2.5",
    displayName: "Composer 2.5",
    variants: [
      { displayName: "Composer 2.5", isDefault: true, params: [{ id: "fast", value: "false" }] },
      { displayName: "Composer 2.5 Fast", params: [{ id: "fast", value: "true" }] },
    ],
  },
];

const effort = (value: string) => ({ id: "reasoning_effort", value });
const context = (value: string) => ({ id: "context", value });
const multi = "m_multi";
const highMax = { id: multi, params: [effort("high"), context("1m")], maxMode: true };
const routerSpeed = { id: "auto-smart", params: [{ id: "optimize_for", value: "speed" }] };
const CATALOG: ModelListItem[] = [
  ...PLUS_CATALOG,
  { id: multi, displayName: "Multi", variants: [
    { displayName: "Low", params: [effort("low"), context("256k")], isDefault: true },
    { displayName: "High", params: [effort("high"), context("256k")] },
    { displayName: "High Max", params: highMax.params, isMaxMode: true },
  ] },
  { id: "m_auto", displayName: "Auto" },
  { id: "auto-smart", displayName: "Router", parameters: [
    { id: "optimize_for", values: [{ value: "balanced" }, { value: "speed" }] },
  ] },
];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "omb-grok-agent-host-"));
});

afterEach(() => {
  removeTempDir(scratch);
});

function fakeSdk(list: () => Promise<ModelListItem[]>, wait?: () => Promise<void>) {
  const created: AgentOptions[] = [];
  const sent: SendOptions[] = [];
  const listKeys: (string | undefined)[] = [];
  const close = vi.fn();
  const agent = {
    agentId: "agent-plus",
    model: { id: "grok-4.7" },
    close,
    async reload() {},
    async send(_message: unknown, options: SendOptions) {
      sent.push(options);
      return {
        id: "run-1", status: "finished", async cancel() {}, async *stream() {},
        async wait() { await wait?.(); return { id: "run-1", status: "finished" }; },
      };
    },
  } as unknown as SDKAgent;
  const sdk: GrokBuildSdk = {
    JsonlLocalAgentStore,
    Agent: {
      async create(options) { created.push(options); return agent; },
      async resume(_agentId, options) { created.push(options as AgentOptions); Object.assign(agent, { model: options?.model }); return agent; },
    },
    Cursor: { models: { async list(options) { listKeys.push(options?.apiKey); return list(); } } },
  };
  return { sdk, agent, created, sent, listKeys, close };
}

function host(sdk: GrokBuildSdk, defaultModel: string, notify: Notify = () => {}): AgentHost {
  const out = new AgentHost({ sdk, policy: { sandbox: false, autoReview: false, settingSources: [] }, storeDir: join(scratch, "agents"), defaultModel, notify });
  out.authenticate("key_plus_1234");
  return out;
}

describe("AgentHost subagent tool inheritance", () => {
  it.each<{ scope: ToolScope | undefined; inherit: boolean; native?: string[]; excluded?: string[] }>([
    { scope: undefined, inherit: false },
    { scope: {}, inherit: false },
    { scope: { allow: ["native:*"] }, inherit: false },
    { scope: { allow: ["native:*", "mcp:a:x"] }, inherit: false },
    { scope: { deny: ["mcp:a:x"] }, inherit: false },
    { scope: { allow: ["native:read", "native:task"] }, inherit: true, native: ["read", "task"] },
    { scope: { allow: ["native:read"] }, inherit: true, native: ["read"] },
    { scope: { allow: ["mcp:a:x"] }, inherit: true, native: [] },
    { scope: { allow: [] }, inherit: true, native: [] },
    { scope: { deny: ["native:*"] }, inherit: true, native: [] },
    { scope: { deny: ["native:shell"] }, inherit: true, excluded: ["shell"] },
    { scope: { allow: ["native:*"], deny: ["native:shell"] }, inherit: true, excluded: ["shell"] },
    {
      scope: { allow: ["native:read", "native:task", "native:shell"], deny: ["native:shell"] },
      inherit: true, native: ["read", "task", "shell"], excluded: ["shell"],
    },
  ])("sets inheritance to $inherit on create and resume for $scope", async ({ scope, inherit, native, excluded }) => {
    for (const hasMcp of [false, true]) {
      const servers = hasMcp ? [{ name: "a", command: "node" }] : [];
      const selection = grokBuildToolOptions(scope, hasMcp);
      const fake = fakeSdk(async () => []);
      const agents = host(fake.sdk, "grok-4.7");
      const id = await agents.newSession(scratch, servers, selection);
      agents.close(id);
      await agents.loadSession(id, scratch, servers, selection);
      expect(fake.created).toHaveLength(2);
      for (const options of fake.created) {
        expect(options.tools).toEqual(native && [...native, ...(hasMcp ? ["mcp"] : [])]);
        expect(options.disallowedTools).toEqual(excluded);
        expect(options.local?.subagentInherit).toStrictEqual(inherit ? {} : undefined);
      }
    }
  });

  it("omits inheritance for an empty exclusion list alone", async () => {
    const fake = fakeSdk(async () => []);
    await host(fake.sdk, "grok-4.7").newSession(scratch, [], { disallowedTools: [] });
    expect(fake.created[0]?.local).not.toHaveProperty("subagentInherit");
  });

  it("replaces the cached agent when restricting shell and again when restoring defaults", async () => {
    const fake = fakeSdk(async () => []);
    const agents = host(fake.sdk, "grok-4.7");
    const id = await agents.newSession(scratch, []);
    const restricted = grokBuildToolOptions({ deny: ["native:shell"] }, false);
    await agents.loadSession(id, scratch, [], restricted);
    await agents.loadSession(id, scratch, [], restricted);
    expect(fake.close).toHaveBeenCalledTimes(1);
    expect(fake.created[1]).toMatchObject({ disallowedTools: ["shell"], local: { subagentInherit: {} } });
    await agents.loadSession(id, scratch, []);
    expect(fake.close).toHaveBeenCalledTimes(2);
    expect(fake.created).toHaveLength(3);
    expect(fake.created[2]?.disallowedTools).toBeUndefined();
    expect(fake.created[2]?.local).not.toHaveProperty("subagentInherit");
  });
});

describe("AgentHost run updates", () => {
  it("sends a quiet session update for each reconnect attempt and keeps the failed run's request id", async () => {
    const fake = fakeSdk(async () => PLUS_CATALOG);
    const notify = vi.fn();
    const agents = host(fake.sdk, "grok-4.7", notify);
    fake.agent.summarize = vi.fn();
    const id = await agents.newSession(scratch, []);
    fake.agent.send = async (_, options) => {
      options?.local?.onConnectionStateChange?.({ state: "connected" });
      options?.local?.onConnectionStateChange?.({ state: "reconnecting", attempt: 1 });
      return { requestId: "req-a", async wait() { return { status: "error", error: { code: "E", message: "failed" } }; } } as never;
    };
    await expect(agents.prompt(id, [])).rejects.toMatchObject({ data: { grokBuild: "run_error", code: "E", requestId: "req-a" } });
    expect(notify.mock.calls).toEqual([
      [id, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Summarize the conversation" }] }],
      [id, { sessionUpdate: "session_info_update", _meta: { grokBuild: { reconnecting: 1 } } }],
    ]);
  });

  it.each([true, false])("counts queued turn usage once with final usage present=%s", async (hasTotal) => {
    const fake = fakeSdk(async () => PLUS_CATALOG);
    const agents = host(fake.sdk, "grok-4.7");
    const id = await agents.newSession(scratch, []);
    let started!: () => void, finish!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const usage = { inputTokens: 10, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 1, totalTokens: 16 };
    const queued = {
      async *stream() {
        yield { type: "usage", usage };
        yield { type: "usage", usage };
      },
      async wait() { return { status: "finished", usage: hasTotal ? usage : undefined }; },
    };
    fake.agent.send = async () => ({
      async wait() { started(); await gate; return { status: "finished" }; },
      async steer() { finish(); return { outcome: "queued", run: queued }; },
    }) as never;
    const first = agents.prompt(id, []);
    await ready;
    const next = agents.prompt(id, [{ type: "text", text: "next" }]);
    await first;
    expect(await next).toEqual({ stopReason: "end_turn", usage: hasTotal
      ? { inputTokens: 11, outputTokens: 2, cachedReadTokens: 3, totalTokens: 16 }
      : { inputTokens: 22, outputTokens: 4, cachedReadTokens: 6, totalTokens: 32 } });
  });
});

describe("AgentHost model selection", () => {
  it("sends the one variant a plan allows with the model, on create and on every prompt", async () => {
    const fake = fakeSdk(async () => PLUS_CATALOG);
    const agents = host(fake.sdk, "grok-4.7");
    const sessionId = await agents.newSession(scratch, []);
    await agents.prompt(sessionId, [{ type: "text", text: "hi" }]);

    const fixed = { id: "grok-4.7", params: [{ id: "context", value: "256k" }, { id: "reasoning_effort", value: "medium" }, { id: "fast", value: "false" }] };
    expect(fake.created[0]?.model).toEqual(fixed);
    expect(fake.sent[0]?.model).toEqual(fixed);
    expect(fake.listKeys).toEqual(["key_plus_1234"]);
  });

  it("runs a model offered at standard speed and Fast at standard, and its -fast entry at Fast", async () => {
    const fake = fakeSdk(async () => PLUS_CATALOG);
    const agents = host(fake.sdk, "composer-2.5");
    const sessionId = await agents.newSession(scratch, []);
    await agents.prompt(sessionId, [{ type: "text", text: "hi" }]);
    await agents.setModel(sessionId, "composer-2.5-fast");
    await agents.prompt(sessionId, [{ type: "text", text: "again" }]);

    expect(fake.created[0]?.model).toEqual({ id: "composer-2.5", params: [{ id: "fast", value: "false" }] });
    expect(fake.sent[0]?.model).toEqual({ id: "composer-2.5", params: [{ id: "fast", value: "false" }] });
    expect(fake.sent[1]?.model).toEqual({ id: "composer-2.5", params: [{ id: "fast", value: "true" }] });
  });

  it("resumes a session on a model's -fast entry at Fast, and on its own id at standard", async () => {
    for (const [picked, fast] of [["composer-2.5-fast", "true"], ["composer-2.5", "false"]] as const) {
      const fake = fakeSdk(async () => PLUS_CATALOG);
      const agents = host(fake.sdk, picked);
      await agents.loadSession("agent-plus", scratch, []);
      await agents.prompt("agent-plus", [{ type: "text", text: "hi" }]);

      expect(agents.model("agent-plus")).toBe(picked);
      expect(fake.sent[0]?.model).toEqual({ id: "composer-2.5", params: [{ id: "fast", value: fast }] });
    }
  });

  it("leaves a model with several other variants, or one the list doesn't name, as the id alone", async () => {
    const fake = fakeSdk(async () => [...PLUS_CATALOG, { id: "gpt-6", displayName: "GPT 6", variants: [{ displayName: "low", params: [{ id: "reasoning_effort", value: "low" }] }, { displayName: "high", params: [{ id: "reasoning_effort", value: "high" }] }] }]);
    const agents = host(fake.sdk, "gpt-6");
    await agents.newSession(scratch, []);
    const unknown = host(fake.sdk, "default");
    const sessionId = await unknown.newSession(scratch, []);
    await unknown.prompt(sessionId, [{ type: "text", text: "hi" }]);

    expect(fake.created[0]?.model).toEqual({ id: "gpt-6" });
    expect(fake.sent[0]?.model).toEqual({ id: "default" });
  });

  it("goes ahead with the id alone when the model list can't be read, and asks again next time", async () => {
    let calls = 0;
    const fake = fakeSdk(async () => {
      calls += 1;
      if (calls === 1) throw new Error("network down");
      return PLUS_CATALOG;
    });
    const agents = host(fake.sdk, "grok-4.7");
    const sessionId = await agents.newSession(scratch, []);
    await agents.prompt(sessionId, [{ type: "text", text: "hi" }]);

    expect(fake.created[0]?.model).toEqual({ id: "grok-4.7" });
    expect(fake.sent[0]?.model).toMatchObject({ id: "grok-4.7", params: [{ id: "context", value: "256k" }, { id: "reasoning_effort", value: "medium" }, { id: "fast", value: "false" }] });
    expect(calls).toBe(2);
  });

  it("goes ahead with the id alone when the model list doesn't answer in time", async () => {
    vi.useFakeTimers();
    try {
      const fake = fakeSdk(() => new Promise<ModelListItem[]>(() => {}));
      const agents = host(fake.sdk, "grok-4.7");
      const created = agents.newSession(scratch, []);
      await vi.advanceTimersByTimeAsync(10_000);
      await created;

      expect(fake.created[0]?.model).toEqual({ id: "grok-4.7" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("doesn't start a prompt stopped while its model's settings were still being read, and runs the next one", async () => {
    let calls = 0;
    let answer: (models: ModelListItem[]) => void = () => {};
    const fake = fakeSdk(() => {
      calls += 1;
      if (calls === 1) return Promise.reject(new Error("network down"));
      return new Promise<ModelListItem[]>((resolve) => { answer = resolve; });
    });
    const agents = host(fake.sdk, "grok-4.7");
    const sessionId = await agents.newSession(scratch, []);
    const stopped = agents.prompt(sessionId, [{ type: "text", text: "hi" }]);
    await vi.waitFor(() => expect(calls).toBe(2));
    await agents.cancel(sessionId);
    answer(PLUS_CATALOG);

    await expect(stopped).resolves.toEqual({ stopReason: "cancelled" });
    expect(fake.sent).toEqual([]);
    await agents.prompt(sessionId, [{ type: "text", text: "again" }]);
    expect(fake.sent).toHaveLength(1);
  });

  it("reads the list again for a different key", async () => {
    const fake = fakeSdk(async () => PLUS_CATALOG);
    const agents = host(fake.sdk, "grok-4.7");
    await agents.newSession(scratch, []);
    agents.authenticate("key_other_5678");
    await agents.newSession(scratch, []);

    expect(fake.listKeys).toEqual(["key_plus_1234", "key_other_5678"]);
  });
});

it("gives a resumed session the selection it is loaded with, not the one it was created with", async () => {
  ensureDirs();
  const created: unknown[] = [];
  const resumed: unknown[] = [];
  let closed = 0;
  const agent = (agentId: string): SDKAgent => ({
    agentId,
    model: { id: "composer-2.5" },
    close() { closed += 1; },
    async reload() {},
    async send() { throw new Error("unused in unit test"); },
  } as unknown as SDKAgent);
  const sdk: GrokBuildSdk = {
    JsonlLocalAgentStore,
    Agent: {
      async create(options) {
        const agentId = "agent-selection";
        const store = options.local!.store as unknown as LocalAgentStore;
        const now = Date.now();
        await store.agents.create({ agent: { agentId, cwd: scratch, status: "idle", createdAt: now, updatedAt: now } });
        created.push(options);
        return agent(agentId);
      },
      async resume(agentId, options) {
        resumed.push(options);
        return agent(agentId);
      },
    },
  };
  const agents = new AgentHost({
    sdk,
    policy: { sandbox: false, autoReview: false, settingSources: [] },
    storeDir: join(scratch, "agents"),
    defaultModel: "composer-2.5",
    notify: () => {},
  });
  agents.authenticate("key_test_1234");

  const sessionId = await agents.newSession(scratch, [], { disallowedTools: ["generateImage"] });
  expect(created.at(-1)).toMatchObject({ disallowedTools: ["generateImage"] });

  await agents.loadSession(sessionId, scratch, [], { disallowedTools: ["generateImage"] });
  expect(resumed).toEqual([]);
  expect(closed).toBe(0);
  await agents.loadSession(sessionId, scratch, [], { tools: ["read", "mcp"] });
  expect(resumed).toHaveLength(1);
  expect(resumed[0]).toMatchObject({ tools: ["read", "mcp"] });
  expect(closed).toBe(1);
});

describe("Grok Build session configuration", () => {
  it("rejects invalid requests atomically and leaves the next prompt's full selection intact", async () => {
    const fake = fakeSdk(async () => CATALOG);
    const agents = host(fake.sdk, multi);
    const id = await agents.newSession(scratch, []);
    await agents.setMode(id, "plan");
    await agents.setConfigOption(id, "thought_level", "context=1m,reasoning_effort=high");
    const before = agents.state(id);
    for (const [key, value] of [
      ["bad", "high"], ["", "high"], ["mode", ""], [null, "low"], ["context", 1], ["mode", "turbo"],
      ["model", "missing"], ["optimize_for", "speed"], ["reasoning_effort", "ultra"], ["reasoning_effort", "low"],
      ["thought_level", "context=1m,reasoning_effort=low"], ["fast", "true"],
    ]) {
      await expect(agents.setConfigOption(id, key, value)).rejects.toMatchObject({ code: -32602 });
      expect(agents.state(id)).toEqual(before);
      await agents.prompt(id, []);
      expect(fake.sent.at(-1)).toMatchObject({ model: highMax, mode: "plan" });
    }
    await expect(agents.setConfigOption("other", "mode", "agent")).rejects.toMatchObject({ code: -32602 });
    await expect(agents.setModel(id, "missing")).rejects.toBeInstanceOf(BridgeError);
    expect(agents.state(id)).toEqual(before);
    await agents.setModel(id, "grok-4.7");
    const plus = agents.state(id);
    await expect(agents.setConfigOption(id, "optimize_for", "cost")).rejects.toMatchObject({ code: -32602 });
    expect(agents.state(id)).toEqual(plus);
  });

  it.each(["set_model", "set_config_option"])("reconciles individual parameters, defaults and speed aliases through %s", async (method) => {
    const fake = fakeSdk(async () => CATALOG);
    const agents = host(fake.sdk, multi);
    const id = await agents.newSession(scratch, []);
    const select = (model: string) => method === "set_model" ? agents.setModel(id, model) : agents.setConfigOption(id, "model", model);
    for (const [model, expected] of [
      [multi, highMax],
      ["grok-4.7", { id: "grok-4.7", params: PLUS_CATALOG[0].variants![0].params }],
      ["composer-2.5-fast", { id: "composer-2.5", params: [{ id: "fast", value: "true" }] }],
      ["composer-2.5", { id: "composer-2.5", params: [{ id: "fast", value: "false" }] }],
      ["auto-smart", { id: "auto-smart", params: [{ id: "optimize_for", value: "balanced" }] }],
    ] as const) {
      await select(multi);
      await agents.setConfigOption(id, "reasoning_effort", "high");
      const max = await agents.setConfigOption(id, "context", "1m");
      expect(acpVariantOption(max)?.currentValue).toBe("context=1m,reasoning_effort=high");
      const reply = await select(model);
      expect(reply.configOptions[0].currentValue).toBe(model);
      await agents.prompt(id, []);
      expect(fake.sent.at(-1)?.model).toEqual(expected);
    }
    await select(multi);
    await agents.prompt(id, []);
    expect(fake.sent.at(-1)?.model).toEqual({ id: multi, params: [effort("low"), context("256k")] });
    await agents.setConfigOption(id, "thought_level", "context=1m,reasoning_effort=high");
    await agents.setConfigOption(id, "context", "256k");
    await agents.prompt(id, []);
    expect(fake.sent.at(-1)?.model).toEqual({ id: multi, params: [effort("high"), context("256k")] });
  });

  it.each([
    [highMax, "context=1m,reasoning_effort=high"],
    [routerSpeed, "speed"],
  ] as const)("seeds cold resume from the persisted document and preserves %j through a tool scope change", async (model, variant) => {
    const fake = fakeSdk(async () => CATALOG);
    const agents = host(fake.sdk, "m_auto");
    const agentId = fake.agent.agentId;
    const store = createIsolatedAgentStore(fake.sdk, join(scratch, "agents"), agentId);
    const agent = { agentId, model, cwd: scratch, status: "idle" as const, createdAt: 1, updatedAt: 1 };
    await store.agents.create({ agent });
    await agents.loadSession(agentId, scratch, []);
    expect(fake.created[0].model).toEqual(model);
    expect(acpVariantOption(agents.state(agentId))?.currentValue).toBe(variant);
    await agents.prompt(agentId, []);
    expect(fake.sent.at(-1)?.model).toEqual(model);
    await agents.setMode(agentId, "plan");
    await agents.loadSession(agentId, scratch, []);
    expect(fake.created).toHaveLength(1);
    await agents.loadSession(agentId, scratch, [], { tools: ["read"] });
    expect(fake.created[1]).toMatchObject({ model, tools: ["read"] });
    expect(acpVariantOption(agents.state(agentId))?.currentValue).toBe(variant);
    await agents.prompt(agentId, []);
    expect(fake.sent.at(-1)).toMatchObject({ model, mode: "plan" });
  });

  it("restores the latest SDK run by turn number and gives unsent overrides priority on reload", async () => {
    const fake = fakeSdk(async () => CATALOG);
    const agents = host(fake.sdk, "m_auto");
    const agentId = fake.agent.agentId;
    const store = createIsolatedAgentStore(fake.sdk, join(scratch, "agents"), agentId);
    const agent = { agentId, model: routerSpeed, cwd: scratch, status: "idle" as const, createdAt: 1, updatedAt: 1 };
    await store.agents.create({ agent });
    for (const [turnNumber, model] of [[2, highMax], [1, routerSpeed], [3, { id: "" }]] as const) {
      await store.runs.create({ run: {
        agentId, runId: "run-" + turnNumber, turnNumber, model, status: "finished", createdAt: turnNumber, updatedAt: turnNumber,
      } });
    }
    await agents.loadSession(agentId, scratch, []);
    expect(fake.created[0].model).toEqual(highMax);
    await agents.setModel(agentId, "auto-smart");
    await agents.setConfigOption(agentId, "optimize_for", "speed");
    await agents.loadSession(agentId, scratch, [], { tools: [] });
    expect(fake.created[1].model).toEqual(routerSpeed);
  });

  it("hydrates the model reported by the resumed agent", async () => {
    const fake = fakeSdk(async () => CATALOG);
    fake.sdk.Agent.resume = async () => Object.assign(fake.agent, { model: highMax });
    const agents = host(fake.sdk, "m_auto");
    const id = fake.agent.agentId;
    await agents.loadSession(id, scratch, []);
    expect(agents.state(id).configOptions.map(({ id, currentValue }) => [id, currentValue])).toEqual([
      ["model", multi], ["mode", "agent"], ["thought_level", "context=1m,reasoning_effort=high"],
      ["reasoning_effort", "high"], ["context", "1m"],
    ]);
    await agents.prompt(id, []);
    expect(fake.sent[0].model).toEqual(highMax);
  });

  it("omits currentValue until selected on models without a default and keeps maxMode across resume without Max metadata", async () => {
    const paramCatalog: ModelListItem[] = [
      { id: "effort", displayName: "Effort", parameters: [{ id: "reasoning_effort", values: [{ value: "low" }, { value: "high" }] }] },
      { id: "ctx", displayName: "Context", parameters: [{ id: "context", values: [{ value: "256k" }, { value: "1m" }] }] },
    ];
    const fake = fakeSdk(async () => paramCatalog);
    const agents = host(fake.sdk, "effort");
    const id = await agents.newSession(scratch, []);
    expect(acpVariantOption(agents.state(id))).toEqual({
      configId: "reasoning_effort", options: [{ id: "low", label: "Low" }, { id: "high", label: "High" }],
    });
    const resumeId = "resume-max-id";
    const store = createIsolatedAgentStore(fake.sdk, join(scratch, "agents"), resumeId);
    const saved = { id: "ctx", params: [context("1m")], maxMode: true };
    const agent = { agentId: resumeId, model: saved, cwd: scratch, status: "idle" as const, createdAt: 1, updatedAt: 1 };
    await store.agents.create({ agent });
    fake.sdk.Agent.resume = async () => Object.assign(fake.agent, { agentId: resumeId, model: { id: "ctx", params: [context("1m")] } });
    await agents.loadSession(resumeId, scratch, []);
    await agents.prompt(resumeId, []);
    expect(fake.sent.at(-1)?.model).toEqual(saved);
  });

  it("preserves an explicitly selected empty-parameter variant across reload and catalog refresh while keeping unselected variants unset", async () => {
    const stdMax = (standardParams: Array<{ id: string; value: string }> = []): ModelListItem[] => [
      {
        id: "m_std",
        displayName: "Standard or Max",
        variants: [
          { displayName: "Standard", params: standardParams },
          { displayName: "Max", params: [context("1m")], isMaxMode: true },
        ],
      },
      { id: "m_other", displayName: "Other" },
    ];
    let items = stdMax();
    let seq = 0;
    const fake = fakeSdk(async () => items);
    fake.sdk.Agent.create = async (options) => ({ ...fake.agent, agentId: `agent-std-${++seq}`, model: options.model });
    fake.sdk.Agent.resume = async (agentId) => ({ ...fake.agent, agentId, model: { id: "m_std" } });
    const agents = host(fake.sdk, "m_std");
    const unselected = await agents.newSession(scratch, []);
    expect(acpVariantOption(agents.state(unselected))?.currentValue).toBeUndefined();
    await agents.loadSession(unselected, scratch, [], { tools: ["read"] });
    expect(acpVariantOption(agents.state(unselected))?.currentValue).toBeUndefined();

    const id = await agents.newSession(scratch, []);
    await agents.setConfigOption(id, "thought_level", "standard");
    expect(acpVariantOption(agents.state(id))?.currentValue).toBe("standard");
    await agents.loadSession(id, scratch, [], { tools: ["read"] });
    expect(acpVariantOption(agents.state(id))?.currentValue).toBe("standard");

    const helper = await agents.newSession(scratch, []);
    items = [...stdMax(), { id: "m_new", displayName: "New" }];
    await agents.setModel(helper, "m_new");
    await agents.setMode(id, "plan");
    expect(acpVariantOption(agents.state(id))?.currentValue).toBe("standard");

    items = [...stdMax([context("256k")]), { id: "m_newer", displayName: "Newer" }];
    await agents.setModel(helper, "m_newer");
    await agents.setMode(id, "agent");
    expect(acpVariantOption(agents.state(id))?.currentValue).toBeUndefined();
  });

  it("refreshes the cached model catalog once before rejecting an unknown model and retains existing options if refresh fails", async () => {
    let calls = 0;
    let seq = 0;
    let items: ModelListItem[] = [{ id: "m_old", displayName: "Old" }];
    let fail = false;
    const fake = fakeSdk(async () => {
      calls += 1;
      if (fail) throw new Error("catalog offline");
      return items;
    });
    fake.sdk.Agent.create = async (options) => ({ ...fake.agent, agentId: `agent-refresh-${++seq}`, model: options.model });
    const agents = host(fake.sdk, "m_old");
    const id = await agents.newSession(scratch, []);
    expect(calls).toBe(1);

    items = [{ id: "m_old", displayName: "Old" }, { id: "m_new", displayName: "New" }];
    const switched = await agents.setModel(id, "m_new");
    expect(calls).toBe(2);
    expect(switched.configOptions[0].currentValue).toBe("m_new");
    expect(switched.configOptions[0].options.map((option) => option.value)).toEqual(["m_old", "m_new"]);
    const second = await agents.newSession(scratch, []);
    expect(agents.state(second).configOptions[0].options.map((option) => option.value)).toEqual(["m_old", "m_new"]);
    expect(calls).toBe(2);

    fail = true;
    await expect(agents.setModel(id, "m_missing")).rejects.toMatchObject({ code: -32602 });
    expect(calls).toBe(3);
    expect(agents.state(id).configOptions[0].currentValue).toBe("m_new");
    expect(agents.state(id).configOptions[0].options.map((option) => option.value)).toEqual(["m_old", "m_new"]);
    const third = await agents.newSession(scratch, []);
    expect(agents.state(third).configOptions[0].options.map((option) => option.value)).toEqual(["m_old", "m_new"]);
    expect(calls).toBe(3);

    fail = false;
    items = [];
    await expect(agents.setModel(id, "m_still_missing")).rejects.toMatchObject({ code: -32602 });
    expect(calls).toBe(4);
    expect(agents.state(id).configOptions[0].options.map((option) => option.value)).toEqual(["m_old", "m_new"]);
    const fourth = await agents.newSession(scratch, []);
    expect(agents.state(fourth).configOptions[0].options.map((option) => option.value)).toEqual(["m_old", "m_new"]);
  });

  it("distinguishes regular and Max variants that share parameters across selection and reload", async () => {
    const pairCatalog: ModelListItem[] = [
      {
        id: "m_pair",
        displayName: "Pair",
        variants: [
          { displayName: "Low", params: [effort("low")], isDefault: true },
          { displayName: "High", params: [effort("high")] },
          { displayName: "High", params: [effort("high")], isMaxMode: true },
        ],
      },
    ];
    let seq = 0;
    const fake = fakeSdk(async () => pairCatalog);
    fake.sdk.Agent.create = async (options) => ({ ...fake.agent, agentId: `agent-pair-${++seq}`, model: options.model });
    fake.sdk.Agent.resume = async (agentId, options) => ({ ...fake.agent, agentId, model: options?.model });
    const agents = host(fake.sdk, "m_pair");
    const id = await agents.newSession(scratch, []);
    expect(acpVariantOption(agents.state(id))?.options).toEqual([
      { id: "low", label: "Low" },
      { id: "high", label: "High" },
      { id: "high-max", label: "High (Max)" },
    ]);

    await agents.setConfigOption(id, "reasoning_effort", "high");
    await agents.loadSession(id, scratch, [], { tools: ["read"] });
    expect(acpVariantOption(agents.state(id))?.currentValue).toBe("high");
    await agents.prompt(id, []);
    expect(fake.sent.at(-1)?.model).toEqual({ id: "m_pair", params: [effort("high")] });

    await agents.setConfigOption(id, "reasoning_effort", "high-max");
    await agents.loadSession(id, scratch, [], { tools: [] });
    expect(acpVariantOption(agents.state(id))?.currentValue).toBe("high-max");
    await agents.prompt(id, []);
    expect(fake.sent.at(-1)?.model).toEqual({ id: "m_pair", params: [effort("high")], maxMode: true });
  });
});

describe("Grok Build configuration races", () => {
  async function delayedCatalog() {
    const reading = deferred<void>();
    const catalog = deferred<ModelListItem[]>();
    let first = true;
    const fake = fakeSdk(async () => {
      if (first) {
        first = false;
        throw new Error("offline");
      }
      reading.resolve();
      return catalog.promise;
    });
    const agents = host(fake.sdk, multi);
    const id = await agents.newSession(scratch, []);
    return { agents, id, fake, reading: reading.promise, release: () => catalog.resolve(CATALOG) };
  }

  it("validates a queued effort against the model selected while discovery was pending", async () => {
    const { agents, id, fake, reading, release } = await delayedCatalog();
    const switching = agents.setConfigOption(id, "model", "m_auto");
    await reading;
    const effortChange = agents.setConfigOption(id, "reasoning_effort", "high");
    release();
    const selected = await switching;
    await expect(effortChange).rejects.toMatchObject({ code: -32602 });
    expect(agents.state(id)).toEqual(selected);
    await agents.prompt(id, []);
    expect(fake.sent[0].model).toEqual({ id: "m_auto" });
  });

  it("changes the next prompt's settings while an active run still holds its own snapshot", async () => {
    const active = deferred<void>();
    const gate = deferred<void>();
    const fake = fakeSdk(async () => CATALOG, () => { active.resolve(); return gate.promise; });
    const agents = host(fake.sdk, multi);
    const id = await agents.newSession(scratch, []);
    await agents.setConfigOption(id, "thought_level", "context=1m,reasoning_effort=high");
    const running = agents.prompt(id, []);
    await active.promise;
    await agents.setMode(id, "plan");
    await agents.setModel(id, "auto-smart");
    await agents.setConfigOption(id, "optimize_for", "speed");
    expect(fake.sent[0]).toMatchObject({ model: highMax, mode: "agent" });
    gate.resolve();
    await running;
    await agents.prompt(id, []);
    expect(fake.sent[1]).toMatchObject({ model: routerSpeed, mode: "plan" });
  });

  it("snapshots all settings together when a switch races prompt startup", async () => {
    const { agents, id, fake, reading, release } = await delayedCatalog();
    const starting = agents.prompt(id, []);
    await reading;
    const switching = agents.setModel(id, "composer-2.5-fast");
    release();
    await Promise.all([starting, switching]);
    expect(fake.sent[0].model).toEqual({ id: multi, params: [effort("low"), context("256k")] });
    await agents.prompt(id, []);
    expect(fake.sent[1].model).toEqual({ id: "composer-2.5", params: [{ id: "fast", value: "true" }] });
  });

  it("rejects pending writes after close, even when the same id is reloaded", async () => {
    const { agents, id, reading, release } = await delayedCatalog();
    const switching = agents.setConfigOption(id, "model", "m_auto");
    await reading;
    agents.close(id);
    release();
    await expect(switching).rejects.toMatchObject({ code: -32602 });
    expect(() => agents.state(id)).toThrow(/Unknown Grok Build session/);
    await agents.loadSession(id, scratch, []);
    expect(agents.model(id)).toBe(multi);
  });

  it("does not publish a resume that finished after close", async () => {
    const fake = fakeSdk(async () => CATALOG);
    const agents = host(fake.sdk, multi);
    const id = await agents.newSession(scratch, []);
    const resuming = deferred<void>();
    const gate = deferred<SDKAgent>();
    const close = vi.spyOn(fake.agent, "close");
    fake.sdk.Agent.resume = async () => { resuming.resolve(); return gate.promise; };
    const loading = agents.loadSession(id, scratch, [], { tools: ["read"] });
    await resuming.promise;
    agents.close(id);
    gate.resolve(fake.agent);
    await expect(loading).rejects.toMatchObject({ code: -32602 });
    expect(close).toHaveBeenCalledTimes(2);
    expect(() => agents.model(id)).toThrow(/Unknown Grok Build session/);
  });
});

describe("Grok Build cancel-during-send and live MCP remount", () => {
  function makeDeferredRun() {
    const bound = deferred<void>();
    const finished = deferred<RunResult>();
    let cancellations = 0;
    let waitCalls = 0;
    const run = {
      id: "run-deferred",
      agentId: "agent-plus",
      status: "running" as const,
      wait() {
        waitCalls += 1;
        bound.resolve();
        return finished.promise;
      },
      async cancel() {
        cancellations += 1;
        finished.resolve({ id: "run-deferred", status: "cancelled" });
      },
      async *stream() {},
    } as unknown as Run;
    return {
      run,
      bound: bound.promise,
      finish: (result: RunResult) => finished.resolve(result),
      cancellations: () => cancellations,
      waitCalls: () => waitCalls,
    };
  }

  it("cancels before config resolves, never calls agent.send, and lets a queued prompt run", async () => {
    const reading = deferred<void>();
    const catalog = deferred<ModelListItem[]>();
    let first = true;
    const fake = fakeSdk(async () => {
      if (first) {
        first = false;
        throw new Error("offline");
      }
      reading.resolve();
      return catalog.promise;
    });
    const sendSpy = vi.spyOn(fake.agent, "send");
    const agents = host(fake.sdk, multi);
    const id = await agents.newSession(scratch, []);

    const stopped = agents.prompt(id, [{ type: "text", text: "first" }]);
    const queued = agents.prompt(id, [{ type: "text", text: "second" }]);
    await agents.cancel(id);
    await reading.promise;
    catalog.resolve(CATALOG);

    await expect(stopped).resolves.toEqual({ stopReason: "cancelled" });
    await expect(queued).resolves.toEqual({ stopReason: "end_turn" });
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy.mock.calls[0]?.[0]).toEqual({ text: "second" });
  });

  it("cancels immediately when stop wins during deferred agent.send, fences late deltas, and preserves a queued prompt", async () => {
    const sending1 = deferred<void>();
    const sent1 = deferred<Run>();
    const sending2 = deferred<void>();
    const sent2 = deferred<Run>();
    const notify = vi.fn();
    const fake = fakeSdk(async () => PLUS_CATALOG);
    const sendOptions: SendOptions[] = [];
    let sendCount = 0;
    fake.agent.send = (_message, options) => {
      sendCount += 1;
      sendOptions.push(options ?? {});
      if (sendCount === 1) {
        sending1.resolve();
        return sent1.promise;
      }
      sending2.resolve();
      return sent2.promise;
    };
    const agents = host(fake.sdk, "grok-4.7", notify);
    const id = await agents.newSession(scratch, []);

    const run1 = makeDeferredRun();
    run1.run.wait = () => {
      throw new Error("wait() must not be called for a run cancelled during send");
    };
    const run2 = makeDeferredRun();

    const first = agents.prompt(id, [{ type: "text", text: "first" }]);
    const second = agents.prompt(id, [{ type: "text", text: "second" }]);
    await sending1.promise;

    sendOptions[0]?.onDelta?.({ update: { type: "text-delta", text: "before-cancel" } });
    await agents.cancel(id);
    await agents.cancel(id);
    sendOptions[0]?.onDelta?.({ update: { type: "text-delta", text: "after-cancel" } });
    sendOptions[0]?.local?.onConnectionStateChange?.({ state: "reconnecting", attempt: 1 });

    sent1.resolve(run1.run);
    await expect(first).resolves.toEqual({ stopReason: "cancelled" });
    expect(run1.cancellations()).toBe(1);

    await sending2.promise;
    sent2.resolve(run2.run);
    await run2.bound;
    sendOptions[0]?.onDelta?.({ update: { type: "text-delta", text: "stale-turn-1" } });
    sendOptions[1]?.onDelta?.({ update: { type: "text-delta", text: "live-turn-2" } });
    run2.finish({ id: "run-2", status: "finished" });
    await expect(second).resolves.toEqual({ stopReason: "end_turn" });
    sendOptions[1]?.onDelta?.({ update: { type: "text-delta", text: "after-turn-2" } });

    expect(notify.mock.calls).toEqual([
      [id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "before-cancel" } }],
      [id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "live-turn-2" } }],
    ]);
  });

  it("cancels once after bind, fences post-cancel deltas, and does not steer a cancelled active run", async () => {
    const sending1 = deferred<void>();
    const sent1 = deferred<Run>();
    const sending2 = deferred<void>();
    const sent2 = deferred<Run>();
    const notify = vi.fn();
    const fake = fakeSdk(async () => PLUS_CATALOG);
    const sendOptions: SendOptions[] = [];
    let sendCount = 0;
    fake.agent.send = (_message, options) => {
      sendCount += 1;
      sendOptions.push(options ?? {});
      if (sendCount === 1) {
        sending1.resolve();
        return sent1.promise;
      }
      sending2.resolve();
      return sent2.promise;
    };
    const agents = host(fake.sdk, "grok-4.7", notify);
    const id = await agents.newSession(scratch, []);

    const cancelGate = deferred<void>();
    const finished1 = deferred<RunResult>();
    const bound1 = deferred<void>();
    let cancellations1 = 0;
    const steerSpy = vi.fn(async () => "complete_delivered" as const);
    const run1 = {
      id: "run-1",
      agentId: "agent-plus",
      status: "running" as const,
      steer: steerSpy,
      wait() {
        bound1.resolve();
        return finished1.promise;
      },
      async cancel() {
        cancellations1 += 1;
        await cancelGate.promise;
        finished1.resolve({ id: "run-1", status: "cancelled" });
      },
      async *stream() {},
    } as unknown as Run;

    const first = agents.prompt(id, [{ type: "text", text: "first" }]);
    await sending1.promise;
    sent1.resolve(run1);
    await bound1.promise;

    sendOptions[0]?.onDelta?.({ update: { type: "text-delta", text: "active-delta" } });
    const cancelling1 = agents.cancel(id);
    const cancelling2 = agents.cancel(id);
    sendOptions[0]?.onDelta?.({ update: { type: "text-delta", text: "post-cancel-delta" } });

    const second = agents.prompt(id, [{ type: "text", text: "follow-up" }]);
    expect(steerSpy).not.toHaveBeenCalled();

    cancelGate.resolve();
    await Promise.all([cancelling1, cancelling2]);
    await expect(first).resolves.toEqual({ stopReason: "cancelled" });
    expect(cancellations1).toBe(1);

    await sending2.promise;
    const run2 = makeDeferredRun();
    sent2.resolve(run2.run);
    await run2.bound;
    run2.finish({ id: "run-2", status: "finished" });
    await expect(second).resolves.toEqual({ stopReason: "end_turn" });

    expect(notify.mock.calls).toEqual([
      [id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "active-delta" } }],
    ]);
  });

  it("cancels a returned run on close during deferred send, after bind, and during queued steer", async () => {
    const notify = vi.fn();
    const fake = fakeSdk(async () => PLUS_CATALOG);
    const sending = deferred<void>();
    const sent = deferred<Run>();
    let capturedOptions: SendOptions | undefined;
    fake.agent.send = (_message, options) => {
      capturedOptions = options;
      sending.resolve();
      return sent.promise;
    };
    const agents = host(fake.sdk, "grok-4.7", notify);
    const id = await agents.newSession(scratch, []);

    const runDuringSend = makeDeferredRun();
    const pendingSend = agents.prompt(id, [{ type: "text", text: "close-during-send" }]);
    await sending.promise;
    agents.close(id);
    capturedOptions?.onDelta?.({ update: { type: "text-delta", text: "after-close" } });
    sent.resolve(runDuringSend.run);
    await expect(pendingSend).rejects.toMatchObject({ code: -32602 });
    expect(runDuringSend.cancellations()).toBe(1);
    expect(runDuringSend.waitCalls()).toBe(0);
    expect(fake.close).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();

    const steerStarted = deferred<void>();
    const steerOutcome = deferred<{ outcome: "queued"; run: Run }>();
    const activeRun = makeDeferredRun();
    activeRun.run.steer = () => {
      steerStarted.resolve();
      return steerOutcome.promise;
    };
    const queuedRun = makeDeferredRun();
    fake.agent.send = async () => activeRun.run;

    const id2 = await agents.newSession(scratch, []);
    const activePrompt = agents.prompt(id2, [{ type: "text", text: "active" }]);
    await activeRun.bound;
    const steeringPrompt = agents.prompt(id2, [{ type: "text", text: "queued-steer" }]);
    await steerStarted.promise;
    agents.close(id2);
    steerOutcome.resolve({ outcome: "queued", run: queuedRun.run });

    await expect(activePrompt).rejects.toMatchObject({ code: -32602 });
    await expect(steeringPrompt).rejects.toMatchObject({ code: -32602 });
    expect(activeRun.cancellations()).toBe(1);
    expect(queuedRun.cancellations()).toBe(1);
  });

  it("remounts MCP servers on live loadSession whenever the configured server list changes and reuses when unchanged", async () => {
    const fake = fakeSdk(async () => CATALOG);
    const resumed: AgentOptions[] = [];
    const baseResume = fake.sdk.Agent.resume;
    fake.sdk.Agent.resume = async (agentId, options) => {
      resumed.push(options as AgentOptions);
      return baseResume(agentId, options);
    };
    const agents = host(fake.sdk, multi);

    const serverA = {
      name: "mcp_a",
      command: "node",
      args: ["a.js"],
      env: [{ name: "K1", value: "1" }, { name: "K2", value: "2" }],
    };
    const serverHttp1 = {
      name: "mcp_http",
      type: "http",
      url: "http://127.0.0.1:9999/mcp",
      headers: [{ name: "Authorization", value: "Bearer tok-1" }],
    };
    const id = await agents.newSession(scratch, [serverA, serverHttp1]);
    await agents.setMode(id, "plan");
    await agents.setConfigOption(id, "thought_level", "context=1m,reasoning_effort=high");

    await agents.loadSession(id, scratch, [
      serverHttp1,
      { ...serverA, env: [{ name: "K2", value: "2" }, { name: "K1", value: "1" }] },
    ]);
    expect(resumed).toHaveLength(0);
    expect(fake.close).toHaveBeenCalledTimes(0);

    const serverB = { name: "mcp_b", command: "node", args: ["b.js"] };
    await agents.loadSession(id, scratch, [serverB]);
    expect(fake.close).toHaveBeenCalledTimes(1);
    expect(resumed).toHaveLength(1);
    expect(resumed[0]?.mcpServers).toEqual({
      mcp_b: { type: "stdio", command: "node", args: ["b.js"], env: {} },
    });
    await agents.prompt(id, [{ type: "text", text: "after-replace" }]);
    expect(fake.sent.at(-1)).toMatchObject({
      model: highMax,
      mode: "plan",
      mcpServers: { mcp_b: { type: "stdio", command: "node", args: ["b.js"], env: {} } },
    });

    await agents.loadSession(id, scratch, [serverHttp1]);
    await agents.loadSession(id, scratch, [{
      ...serverHttp1,
      headers: [{ name: "Authorization", value: "Bearer tok-2" }],
    }]);
    expect(fake.close).toHaveBeenCalledTimes(3);
    expect(resumed).toHaveLength(3);
    expect(resumed[2]?.mcpServers).toEqual({
      mcp_http: { type: "http", url: "http://127.0.0.1:9999/mcp", headers: { Authorization: "Bearer tok-2" } },
    });

    await agents.loadSession(id, scratch, []);
    expect(fake.close).toHaveBeenCalledTimes(4);
    expect(resumed).toHaveLength(4);
    expect(resumed[3]?.mcpServers).toEqual({});
  });

  it("cancels instead of following, resending, or folding when cancel wins during a pending steer", async () => {
    const cases: Array<{
      name: string;
      settle: (outcome: ReturnType<typeof deferred<SteerAckOutcome>>, queuedRun: ReturnType<typeof makeDeferredRun>) => void;
      expectQueuedCancel: number;
    }> = [
      {
        name: "queued with run",
        settle: (outcome, queuedRun) => outcome.resolve({ outcome: "queued", run: queuedRun.run }),
        expectQueuedCancel: 1,
      },
      {
        name: "queued without run",
        settle: (outcome) => outcome.resolve({ outcome: "queued" }),
        expectQueuedCancel: 0,
      },
      {
        name: "revert_to_followup",
        settle: (outcome) => outcome.resolve("revert_to_followup"),
        expectQueuedCancel: 0,
      },
      {
        name: "complete_delivered",
        settle: (outcome) => outcome.resolve("complete_delivered"),
        expectQueuedCancel: 0,
      },
      {
        name: "rejected steer",
        settle: (outcome) => outcome.reject(new Error("steer aborted")),
        expectQueuedCancel: 0,
      },
    ];

    for (const testCase of cases) {
      const fake = fakeSdk(async () => PLUS_CATALOG);
      const activeRun = makeDeferredRun();
      const queuedRun = makeDeferredRun();
      const steerStarted = deferred<void>();
      const steerOutcome = deferred<SteerAckOutcome>();
      activeRun.run.steer = () => {
        steerStarted.resolve();
        return steerOutcome.promise;
      };
      const sendSpy = vi.fn(async () => activeRun.run);
      fake.agent.send = sendSpy;

      const agents = host(fake.sdk, "grok-4.7");
      const id = await agents.newSession(scratch, []);
      const first = agents.prompt(id, [{ type: "text", text: `first-${testCase.name}` }]);
      await activeRun.bound;

      const steering = agents.prompt(id, [{ type: "text", text: `steer-${testCase.name}` }]);
      await steerStarted.promise;

      await agents.cancel(id);
      testCase.settle(steerOutcome, queuedRun);

      await expect(first).resolves.toEqual({ stopReason: "cancelled" });
      await expect(steering).resolves.toEqual({ stopReason: "cancelled" });
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(queuedRun.cancellations()).toBe(testCase.expectQueuedCancel);
      expect(queuedRun.waitCalls()).toBe(0);
    }
  });

  it("cancels a queued steer run if cancel arrives before the active turn hands off to follow", async () => {
    const fake = fakeSdk(async () => PLUS_CATALOG);
    const activeRun = makeDeferredRun();
    const queuedRun = makeDeferredRun();
    const steerDelivered = deferred<void>();
    activeRun.run.steer = async () => {
      steerDelivered.resolve();
      return { outcome: "queued", run: queuedRun.run };
    };
    const sendSpy = vi.fn(async () => activeRun.run);
    fake.agent.send = sendSpy;

    const agents = host(fake.sdk, "grok-4.7");
    const id = await agents.newSession(scratch, []);
    const first = agents.prompt(id, [{ type: "text", text: "active" }]);
    await activeRun.bound;

    const steering = agents.prompt(id, [{ type: "text", text: "queued-before-cancel" }]);
    await steerDelivered.promise;
    await Promise.resolve();

    await agents.cancel(id);

    await expect(first).resolves.toEqual({ stopReason: "cancelled" });
    await expect(steering).resolves.toEqual({ stopReason: "cancelled" });
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(queuedRun.cancellations()).toBe(1);
    expect(queuedRun.waitCalls()).toBe(0);
  });

  it("returns cancelled when agent.send rejects after cancel and still runs the next queued prompt", async () => {
    const sending1 = deferred<void>();
    const sent1 = deferred<Run>();
    const sending2 = deferred<void>();
    const sent2 = deferred<Run>();
    const fake = fakeSdk(async () => PLUS_CATALOG);
    let sendCount = 0;
    fake.agent.send = () => {
      sendCount += 1;
      if (sendCount === 1) {
        sending1.resolve();
        return sent1.promise;
      }
      sending2.resolve();
      return sent2.promise;
    };
    const agents = host(fake.sdk, "grok-4.7");
    const id = await agents.newSession(scratch, []);

    const first = agents.prompt(id, [{ type: "text", text: "first" }]);
    const second = agents.prompt(id, [{ type: "text", text: "second" }]);
    await sending1.promise;
    await agents.cancel(id);
    sent1.reject(new Error("aborted during send"));

    await expect(first).resolves.toEqual({ stopReason: "cancelled" });

    await sending2.promise;
    const run2 = makeDeferredRun();
    sent2.resolve(run2.run);
    await run2.bound;
    run2.finish({ id: "run-2", status: "finished" });
    await expect(second).resolves.toEqual({ stopReason: "end_turn" });
    expect(sendCount).toBe(2);
  });
});
