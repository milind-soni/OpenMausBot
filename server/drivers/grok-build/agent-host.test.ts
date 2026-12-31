import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JsonlLocalAgentStore, type AgentOptions, type LocalAgentStore, type ModelListItem, type SDKAgent, type SendOptions } from "@cursor/sdk";

import type { ToolScope } from "../../../shared/tool-scope.ts";
import { ensureDirs } from "../../config.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { AgentHost, type GrokBuildSdk } from "./agent-host.ts";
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

let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "omb-grok-agent-host-"));
});

afterEach(() => {
  removeTempDir(scratch);
});

function fakeSdk(list: () => Promise<ModelListItem[]>) {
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
      return { id: "run-1", status: "finished", async wait() { return { id: "run-1", status: "finished" }; }, async cancel() {}, async *stream() {} };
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
  return { sdk, created, sent, listKeys, close };
}

function host(sdk: GrokBuildSdk, defaultModel: string): AgentHost {
  const out = new AgentHost({ sdk, policy: { sandbox: false, autoReview: false, settingSources: [] }, storeDir: join(scratch, "agents"), defaultModel, notify: () => {} });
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
    agents.setModel(sessionId, "composer-2.5-fast");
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
    const sessionId = await agents.newSession(scratch, []);
    agents.setModel(sessionId, "default");
    await agents.prompt(sessionId, [{ type: "text", text: "hi" }]);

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
