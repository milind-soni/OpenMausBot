import { afterEach, expect, it, vi } from "vitest";
import { OpenAICompatDriver, advertisedContextWindow } from "./openai-compat.ts";
import { recordEvents } from "../testing/events.ts";
import { compactBudget, contextWindowFor } from "../context-budget.ts";

const KEY = "fixture-key";
const MODEL = "local-qwen";
afterEach(() => { vi.unstubAllGlobals(); });

it.each(["context_length", "context_window", "max_model_len", "max_context_length", "contextWindow"])("accepts advertised %s but ignores output budgets and malformed limits", key => {
  expect(advertisedContextWindow({ [key]: 262144 })).toBe(262144);
  for (const value of [0, -1, 3.2, "262144", null, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(advertisedContextWindow({ [key]: value, max_tokens: 1000 })).toBeUndefined();
  }
  expect(advertisedContextWindow({ top_provider: { context_length: 32768 } })).toBe(32768);
  expect(advertisedContextWindow({ context_length: 131072, top_provider: { context_length: 32768 } })).toBe(32768);
  expect(advertisedContextWindow({ meta: { n_ctx_train: 131072 } })).toBeUndefined();
});

it.each(["context_window", "context_length"])("accepts metadata.%s but ignores invalid token counts", key => {
  expect(advertisedContextWindow({ metadata: { [key]: 262144 } })).toBe(262144);
  for (const value of [undefined, null, 0, -1, 3.2, "262144", true, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(advertisedContextWindow({ metadata: { [key]: value } })).toBeUndefined();
    expect(advertisedContextWindow({ context_length: 32768, metadata: { [key]: value } })).toBe(32768);
  }
});

it("keeps a nested context window separate from its output budget", () => {
  expect(advertisedContextWindow({ metadata: { context_window: 1_000_000, max_output_tokens: 128_000 } })).toBe(1_000_000);
  expect(advertisedContextWindow({ metadata: { max_output_tokens: 128_000 } })).toBeUndefined();
});

it("keeps the smallest valid context capacity across top-level, provider and nested metadata", () => {
  const row = { context_length: 262144, top_provider: { context_length: 32768 }, metadata: { context_window: 131072, context_length: 65536 } };
  expect(advertisedContextWindow(row)).toBe(32768);
  expect(advertisedContextWindow({ ...row, context_length: 16384 })).toBe(16384);
  expect(advertisedContextWindow({ ...row, metadata: { context_window: 8192, context_length: 65536 } })).toBe(8192);
  expect(advertisedContextWindow({ ...row, metadata: { context_window: 65536, context_length: 4096 } })).toBe(4096);
  expect(advertisedContextWindow({ metadata: { context_window: -1, context_length: 65536 } })).toBe(65536);
  expect(advertisedContextWindow({ metadata: { context_window: 8192, context_length: "65536" } })).toBe(8192);
});

it("ignores absent or malformed context metadata without losing an advertised window", () => {
  expect(advertisedContextWindow({})).toBeUndefined();
  for (const metadata of [undefined, null, false, 262144, "262144", [], [{ context_window: 262144 }], {}]) {
    expect(advertisedContextWindow({ metadata })).toBeUndefined();
    expect(advertisedContextWindow({ context_length: 32768, metadata })).toBe(32768);
  }
});

it("falls back to LiteLLM's max_input_tokens, top level or under model_info, only when no other window is advertised", () => {
  expect(advertisedContextWindow({ max_input_tokens: 200000, max_tokens: 8192 })).toBe(200000);
  expect(advertisedContextWindow({ model_info: { max_input_tokens: 128000, max_tokens: 4096 } })).toBe(128000);
  expect(advertisedContextWindow({ context_length: 32768, max_input_tokens: 200000 })).toBe(32768);
  for (const value of [0, -1, 3.2, "200000", null, Infinity]) {
    expect(advertisedContextWindow({ max_input_tokens: value, model_info: { max_input_tokens: value } })).toBeUndefined();
  }
});

it("gives a LiteLLM server's listed models their real window", async () => {
  const inst = await instance([{ id: MODEL, object: "model", model_info: { max_input_tokens: 131072, max_tokens: 8192 } }]);
  try {
    expect(contextWindowFor(MODEL, inst.models)).toBe(131072);
  } finally {
    await inst.dispose();
  }
});

async function instance(rows: unknown[]) {
  vi.stubGlobal("fetch", vi.fn(async input => {
    if (String(input).endsWith("/models")) return new Response(JSON.stringify({ data: rows }));
    return new Response('data: {"choices":[{"delta":{"content":"OK"}}],"usage":{"prompt_tokens":100,"completion_tokens":2}}\n\ndata: [DONE]\n\n');
  }));
  const inst = await OpenAICompatDriver.create({ instanceId: "test", displayName: "Fixture", enabled: true,
    config: { url: "https://endpoint.invalid/v1", apiKeyEnv: "TEST_KEY", model: MODEL }, environment: { TEST_KEY: KEY } });
  await inst.refreshModels!();
  return inst;
}

it.each([
  { context_length: 262144 },
  { metadata: { context_window: 262144 } },
  { metadata: { context_length: 262144 } },
])("carries discovered capacity %j into compaction and reported turn usage", async capacity => {
  const inst = await instance([{ id: MODEL, ...capacity }, { id: "small", max_model_len: 8192 }]);
  const recorder = recordEvents(inst.adapter);
  try {
    expect(inst.models.options.find(option => option.id === MODEL)).toHaveProperty("contextWindow", 262144);
    const window = contextWindowFor(MODEL, inst.models);
    expect(window).toBe(262144);
    expect(compactBudget(window)).toBe(Math.floor(window * 0.8));
    await inst.adapter.sendTurn({ threadId: "window", text: "hello", model: MODEL });
    await recorder.until(event => event.type === "turn.completed");
    expect(recorder.events.find(event => event.type === "thread.token-usage.updated")).toMatchObject({ contextWindow: window, contextTokens: 102 });
    expect(contextWindowFor("small", inst.models)).toBe(8192);
  } finally { recorder.stop(); await inst.dispose(); }
});

it("carries LM Studio's native catalog context into the compaction budget and reported turn usage", async () => {
  const native = [
    { type: "llm", key: MODEL, max_context_length: 131072, loaded_instances: [
      { config: { context_length: 16384 } }, { config: { context_length: 8192 } },
    ] },
    { type: "llm", key: "downloaded", max_context_length: 65536, loaded_instances: [] },
    { type: "llm", key: "invalid", max_context_length: 3.2 },
    { type: "llm", key: "unknown" },
    { type: "embedding", key: "embedding", max_context_length: 4096 },
  ];
  const fetcher = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/api/v1/models")) return Response.json({ models: native });
    if (url.endsWith("/chat/completions")) return new Response('data: {"choices":[{"delta":{"content":"OK"}}],"usage":{"prompt_tokens":100,"completion_tokens":2}}\n\ndata: [DONE]\n\n');
    return new Response("not available", { status: 404 });
  });
  vi.stubGlobal("fetch", fetcher);
  const inst = await OpenAICompatDriver.create({ instanceId: "lmstudio", displayName: "Fixture", enabled: true,
    config: { url: "http://127.0.0.1:1234/v1", apiKeyEnv: "TEST_KEY", model: MODEL, catalog: "lmstudio" }, environment: { TEST_KEY: KEY } });
  const recorder = recordEvents(inst.adapter);
  try {
    await inst.refreshModels!();
    expect(inst.models.options.map(({ id, contextWindow }) => ({ id, contextWindow }))).toEqual([
      { id: MODEL, contextWindow: 8192 }, { id: "downloaded", contextWindow: 65536 },
      { id: "invalid", contextWindow: undefined }, { id: "unknown", contextWindow: undefined },
    ]);
    expect(compactBudget(contextWindowFor(MODEL, inst.models))).toBe(6553);
    await inst.adapter.sendTurn({ threadId: "lmstudio-window", text: "hello", model: MODEL });
    await recorder.until(event => event.type === "turn.completed");
    expect(recorder.events.find(event => event.type === "thread.token-usage.updated")).toMatchObject({ contextWindow: 8192, contextTokens: 102 });
    expect(fetcher.mock.calls.some(([input]) => String(input).endsWith(":1234/v1/models"))).toBe(false);
  } finally { recorder.stop(); await inst.dispose(); }
});

it("uses llama.cpp's slot size rather than its training window, without autoload", async () => {
  const calls: URL[] = [];
  vi.stubGlobal("fetch", vi.fn(async input => {
    const url = new URL(String(input)); calls.push(url);
    return new Response(JSON.stringify(url.pathname.endsWith("/models")
      ? { data: [{ id: MODEL, owned_by: "llamacpp", context_length: 131072, meta: { n_ctx_train: 131072 } }] }
      : { default_generation_settings: { n_ctx: 8192 } }));
  }));
  const inst = await OpenAICompatDriver.create({ instanceId: "llama", displayName: "Fixture", enabled: true,
    config: { url: "http://127.0.0.1:9999/prefix/v1", apiKeyEnv: "TEST_KEY", model: MODEL }, environment: { TEST_KEY: KEY } });
  try {
    await inst.refreshModels!();
    expect(contextWindowFor(MODEL, inst.models)).toBe(8192);
    const props = calls.find(url => url.pathname.endsWith("/props"))!;
    expect(props.pathname).toBe("/prefix/props");
    expect(props.searchParams.get("model")).toBe(MODEL);
    expect(props.searchParams.get("autoload")).toBe("false");
  } finally { await inst.dispose(); }
});

it("keeps unknown limits unknown and does not reuse another model's limit", async () => {
  const inst = await instance([{ id: MODEL, context_length: -1 }, { id: "other", context_length: 262144 }]);
  try {
    expect(inst.models.options.find(option => option.id === MODEL)).not.toHaveProperty("contextWindow");
    expect(contextWindowFor(MODEL, inst.models)).not.toBe(contextWindowFor("other", inst.models));
  } finally { await inst.dispose(); }
});


it.each([new Response("", { status: 404 }), new Response(JSON.stringify({ default_generation_settings: { n_ctx: -1 } }))])("retains catalog capacity when optional runtime props are unavailable or invalid", async response => {
  vi.stubGlobal("fetch", vi.fn(async input => String(input).endsWith("/models")
    ? new Response(JSON.stringify({ data: [{ id: MODEL, owned_by: "llamacpp", context_length: 32768 }] })) : response.clone()));
  const inst = await OpenAICompatDriver.create({ instanceId: "props-fallback", displayName: "Fixture", enabled: true,
    config: OpenAICompatDriver.decodeConfig({ url: "https://endpoint.invalid/v1", apiKeyEnv: "TEST_KEY", model: MODEL }), environment: { TEST_KEY: KEY } });
  try { await inst.refreshModels!(); expect(contextWindowFor(MODEL, inst.models)).toBe(32768); }
  finally { await inst.dispose(); }
});

it("discovers each llama.cpp model's serving capacity without autoloading", async () => {
  const selected: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/models")) return new Response(JSON.stringify({ data: [MODEL, "second-model"].map(id => ({ id, owned_by: "llamacpp", context_length: 131072 })) }));
    expect(url.searchParams.get("autoload")).toBe("false");
    const model = url.searchParams.get("model")!; selected.push(model);
    return new Response(JSON.stringify({ default_generation_settings: { n_ctx: model === MODEL ? 8192 : 16384 } }));
  }));
  const inst = await OpenAICompatDriver.create({ instanceId: "multi-llama", displayName: "Fixture", enabled: true,
    config: { url: "http://127.0.0.1:9999/v1", apiKeyEnv: "TEST_KEY", model: MODEL }, environment: { TEST_KEY: KEY } });
  try { await inst.refreshModels!(); expect(selected).toContain("second-model"); expect(contextWindowFor("second-model", inst.models)).toBe(16384); }
  finally { await inst.dispose(); }
});

it("uses a single-model llama.cpp server's window for a bot model name the server does not list", async () => {
  vi.stubGlobal("fetch", vi.fn(async input => new Response(JSON.stringify(new URL(String(input)).pathname.endsWith("/models")
    ? { data: [{ id: "Qwen3-30B-A3B-Q4_K_M.gguf", owned_by: "llamacpp", context_length: 40960 }] }
    : { default_generation_settings: { n_ctx: 262144 } }))));
  const inst = await OpenAICompatDriver.create({ instanceId: "llama-alias", displayName: "Fixture", enabled: true,
    config: { url: "http://127.0.0.1:9999/v1", apiKeyEnv: "TEST_KEY", model: "qwen3" }, environment: { TEST_KEY: KEY } });
  try { await inst.refreshModels!(); expect(contextWindowFor("qwen3", inst.models)).toBe(262144); }
  finally { await inst.dispose(); }
});

it("keeps an unlisted bot model's window unknown when a llama.cpp server serves several models", async () => {
  vi.stubGlobal("fetch", vi.fn(async input => new Response(JSON.stringify(new URL(String(input)).pathname.endsWith("/models")
    ? { data: [MODEL, "second-model"].map(id => ({ id, owned_by: "llamacpp", context_length: 131072 })) }
    : { default_generation_settings: { n_ctx: 8192 } }))));
  const inst = await OpenAICompatDriver.create({ instanceId: "llama-router", displayName: "Fixture", enabled: true,
    config: { url: "http://127.0.0.1:9999/v1", apiKeyEnv: "TEST_KEY", model: "unlisted" }, environment: { TEST_KEY: KEY } });
  try { await inst.refreshModels!(); expect(inst.models.options.find(option => option.id === "unlisted")).not.toHaveProperty("contextWindow"); }
  finally { await inst.dispose(); }
});

it("keeps an unlisted bot model's window unknown when a single-model llama.cpp server's /props fails", async () => {
  vi.stubGlobal("fetch", vi.fn(async input => new URL(String(input)).pathname.endsWith("/models")
    ? new Response(JSON.stringify({ data: [{ id: "Qwen3-30B-A3B-Q4_K_M.gguf", owned_by: "llamacpp", context_length: 40960 }] }))
    : new Response("down", { status: 500 })));
  const inst = await OpenAICompatDriver.create({ instanceId: "llama-alias-noprops", displayName: "Fixture", enabled: true,
    config: { url: "http://127.0.0.1:9999/v1", apiKeyEnv: "TEST_KEY", model: "qwen3" }, environment: { TEST_KEY: KEY } });
  try { await inst.refreshModels!(); expect(inst.models.options.find(option => option.id === "qwen3")).not.toHaveProperty("contextWindow"); }
  finally { await inst.dispose(); }
});
