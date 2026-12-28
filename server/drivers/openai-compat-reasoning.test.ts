import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ProviderInstance } from "../contracts.ts";
import { recordEvents } from "../testing/events.ts";
import { OpenAICompatDriver } from "./openai-compat.ts";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Serves `rows` as the model list, records what each chat asked for. */
function server(rows: unknown[]) {
  const chats: Array<Record<string, unknown>> = [];
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/models")) return json({ data: rows });
    if (path.endsWith("/chat/completions")) {
      chats.push(JSON.parse(String(init!.body)) as Record<string, unknown>);
      return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Hi." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    }
    return json({ error: "not found" }, 404);
  }));
  return chats;
}

const create = async (config: Record<string, unknown>) => {
  const instance = await OpenAICompatDriver.create({
    instanceId: randomUUID(), displayName: undefined, enabled: true,
    config: OpenAICompatDriver.decodeConfig({ apiKeyEnv: "OMB_FIXTURE_KEY", ...config }), environment: { OMB_FIXTURE_KEY: "fixture-key" },
  });
  await instance.refreshModels?.();
  return instance;
};

async function turn(instance: ProviderInstance, model: string, variant?: string) {
  const recorder = recordEvents(instance.adapter);
  const threadId = randomUUID();
  await instance.adapter.sendTurn({ threadId, text: "hi", model, ...(variant ? { variant } : {}) });
  const completed = await recorder.until((event) => event.type === "turn.completed" && event.threadId === threadId);
  recorder.stop();
  return completed;
}

const variantsOf = (instance: ProviderInstance) => Object.fromEntries(instance.models.options.map((option) => [option.id, option.variants?.map((choice) => choice.id)]));

afterEach(() => vi.unstubAllGlobals());

describe("reasoning effort on an API key", () => {
  it("offers OpenAI's reasoning models the levels, and sends the one picked as reasoning_effort", async () => {
    const chats = server([{ id: "gpt-6.1-sol", created: 5 }, { id: "gpt-5.1-chat-latest", created: 4 }, { id: "gpt-5.2", created: 3 }, { id: "gpt-5-chat-latest", created: 2 }, { id: "gpt-4.1", created: 1 }, { id: "o1-mini", created: 0 }]);
    const instance = await create({ url: "https://llm.example.test/v1", catalog: "openai" });
    try {
      expect(instance.adapter.capabilities.modelVariants).toBe(true);
      expect(variantsOf(instance)).toEqual({
        "gpt-6.1-sol": ["low", "medium", "high"], "gpt-5.1-chat-latest": undefined,
        "gpt-5.2": ["low", "medium", "high"], "gpt-5-chat-latest": undefined, "gpt-4.1": undefined, "o1-mini": undefined,
      });
      await turn(instance, "gpt-5.2", "low");
      await turn(instance, "gpt-5.2");
      expect(await turn(instance, "gpt-4.1", "low"), "a level the model does not list is left out").toMatchObject({ ok: true });
      expect(await turn(instance, "gpt-5.2", "max")).toMatchObject({ ok: true });
      expect(chats.map((chat) => chat.reasoning_effort)).toEqual(["low", undefined, undefined, undefined]);
    } finally { await instance.dispose(); }
  });

  it("marks OpenAI's small models, and turns their reasoning off for quick work only", async () => {
    const chats = server([{ id: "gpt-6.2-sol", created: 4 }, { id: "gpt-6-luna", created: 3 }, { id: "gpt-5.6-luna", created: 2 }, { id: "gpt-5.4-mini", created: 1 }]);
    const instance = await create({ url: "https://llm.example.test/v1", catalog: "openai" });
    const gateway = await create({ url: "https://llm.example.test/v1" });
    const quick = (from: ProviderInstance) => from.models.options.filter((option) => option.quick).map((option) => [option.id, option.quick]);
    try {
      expect(quick(instance)).toEqual([["gpt-6-luna", { variant: "none" }], ["gpt-5.6-luna", { variant: "none" }]]);
      expect(quick(gateway), "another server's models").toEqual([]);
      for (const [model, level] of [["gpt-6-luna", "none"], ["gpt-6-luna", "low"], ["gpt-6-luna", undefined], ["gpt-6.2-sol", "none"]] as const) {
        expect(await turn(instance, model, level)).toMatchObject({ ok: true });
      }
      expect(chats.map((chat) => chat.reasoning_effort)).toEqual(["none", "low", undefined, undefined]);
    } finally { await instance.dispose(); await gateway.dispose(); }
  });

  it("offers an OpenRouter model the levels only when it says it reasons, and sends OpenRouter's own field", async () => {
    const chats = server([{ id: "acme/thinker", supported_parameters: ["tools", "reasoning"] }, { id: "acme/plain", supported_parameters: ["tools"] }]);
    const instance = await create({ url: "https://openrouter.ai/api/v1" });
    try {
      expect(instance.adapter.capabilities.modelVariants).toBe(true);
      expect(variantsOf(instance)).toMatchObject({ "acme/thinker": ["low", "medium", "high", "xhigh", "max"], "acme/plain": undefined });
      await turn(instance, "acme/thinker", "high");
      await turn(instance, "acme/thinker", "max");
      expect(await turn(instance, "acme/thinker", "ultra"), "a level the model does not list is left out").toMatchObject({ ok: true });
      expect(await turn(instance, "acme/plain", "high")).toMatchObject({ ok: true });
      expect(chats.map((chat) => chat.reasoning)).toEqual([{ effort: "high" }, { effort: "max" }, undefined, undefined]);
      expect(chats.every((chat) => chat.reasoning_effort === undefined)).toBe(true);
    } finally { await instance.dispose(); }
  });

  it("offers a compatible server the advertised control and sends its nested field", async () => {
    const chats = server([{ id: "gpt-5.2", supported_parameters: ["reasoning"] }]);
    const instance = await create({ url: "https://llm.example.test/v1" });
    try {
      expect(instance.adapter.capabilities.modelVariants).toBe(true);
      await turn(instance, "gpt-5.2", "high");
      expect(chats[0]).not.toHaveProperty("reasoning_effort");
      expect(chats[0]).toHaveProperty("reasoning", { effort: "high" });
    } finally { await instance.dispose(); }
  });
});

describe("earlier thinking on a server on this network", () => {
  it("asks a local model's chat template to keep earlier thinking, but never sends a Claude model that template option", async () => {
    // A LiteLLM gateway on this machine passes unknown fields on; Bedrock refuses them for Claude, which has no chat template.
    const chats: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/models")) return json({ data: [{ id: "claude-haiku-5-5" }, { id: "qwen3.6-35b-a3b" }] });
      if (!path.endsWith("/chat/completions")) return json({ error: "not found" }, 404);
      const chat = JSON.parse(String(init!.body)) as Record<string, unknown>;
      chats.push(chat);
      if (String(chat.model).startsWith("claude") && chat.chat_template_kwargs !== undefined) {
        return json({ error: { message: "litellm.BadRequestError: BedrockException - {\"message\":\"The model returned the following errors: chat_template_kwargs: Extra inputs are not permitted\"}", code: "400" } }, 400);
      }
      return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Hi." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    }));
    const instance = await create({ url: "http://127.0.0.1:4000/v1" });
    try {
      expect(await turn(instance, "claude-haiku-5-5")).toMatchObject({ ok: true });
      expect(await turn(instance, "qwen3.6-35b-a3b")).toMatchObject({ ok: true });
      expect(chats.map((chat) => [chat.model, chat.chat_template_kwargs])).toEqual([
        ["claude-haiku-5-5", undefined],
        ["qwen3.6-35b-a3b", { preserve_thinking: true }],
      ]);
    } finally { await instance.dispose(); }
  });
});
