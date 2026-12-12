import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JsonlLocalAgentStore, type AgentOptions, type ModelListItem, type SDKAgent, type SendOptions } from "@cursor/sdk";

import { removeTempDir } from "../../testing/cleanup.ts";
import { AgentHost, type GrokBuildSdk } from "./agent-host.ts";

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
  {
    id: "gpt-5.3-codex",
    displayName: "Codex 5.3",
    variants: [
      { displayName: "Codex 5.3 Medium", isDefault: true, params: [{ id: "reasoning_effort", value: "medium" }] },
      { displayName: "Codex 5.3 High", params: [{ id: "reasoning_effort", value: "high" }] },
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
  const agent = {
    agentId: "agent-plus",
    model: { id: "grok-4.7" },
    close() {},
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
      async resume(_agentId, options) { created.push(options as AgentOptions); return agent; },
    },
    Cursor: { models: { async list(options) { listKeys.push(options?.apiKey); return list(); } } },
  };
  return { sdk, created, sent, listKeys };
}

function host(sdk: GrokBuildSdk, defaultModel: string): AgentHost {
  const out = new AgentHost({ sdk, policy: { sandbox: false, autoReview: false, settingSources: [] }, storeDir: join(scratch, "agents"), defaultModel, notify: () => {} });
  out.authenticate("key_plus_1234");
  return out;
}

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

  it("sends explicit fast=false for composer-2.5 and fast=true for composer-2.5-fast", async () => {
    const fake = fakeSdk(async () => PLUS_CATALOG);
    const agents = host(fake.sdk, "composer-2.5");
    const sessionId = await agents.newSession(scratch, []);
    await agents.prompt(sessionId, [{ type: "text", text: "standard" }]);
    agents.setModel(sessionId, "composer-2.5-fast");
    await agents.prompt(sessionId, [{ type: "text", text: "fast" }]);

    expect(fake.created[0]?.model).toEqual({ id: "composer-2.5", params: [{ id: "fast", value: "false" }] });
    expect(fake.sent[0]?.model).toEqual({ id: "composer-2.5", params: [{ id: "fast", value: "false" }] });
    expect(fake.sent[1]?.model).toEqual({ id: "composer-2.5", params: [{ id: "fast", value: "true" }] });
  });

  it("leaves a non-fast multi-variant model, or one the list doesn't name, as the id alone", async () => {
    const fake = fakeSdk(async () => PLUS_CATALOG);
    const agents = host(fake.sdk, "gpt-5.3-codex");
    const sessionId = await agents.newSession(scratch, []);
    agents.setModel(sessionId, "default");
    await agents.prompt(sessionId, [{ type: "text", text: "hi" }]);

    expect(fake.created[0]?.model).toEqual({ id: "gpt-5.3-codex" });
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

  it("offers composer-2.5-fast and keeps Standard explicit when the live list names only the standard variant", async () => {
    const standardOnly: ModelListItem[] = [
      {
        id: "composer-2.5",
        displayName: "Composer 2.5",
        variants: [{ displayName: "Composer 2.5", isDefault: true, params: [{ id: "fast", value: "false" }] }],
      },
    ];
    const fake = fakeSdk(async () => standardOnly);
    const agents = host(fake.sdk, "composer-2.5");
    const sessionId = await agents.newSession(scratch, []);
    await agents.prompt(sessionId, [{ type: "text", text: "standard" }]);
    agents.setModel(sessionId, "composer-2.5-fast");
    await agents.prompt(sessionId, [{ type: "text", text: "fast" }]);

    expect(fake.created[0]?.model).toEqual({ id: "composer-2.5", params: [{ id: "fast", value: "false" }] });
    expect(fake.sent[1]?.model).toEqual({ id: "composer-2.5", params: [{ id: "fast", value: "true" }] });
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
