import { describe, expect, it, vi } from "vitest";

import { createSkillIndexStore } from "./index-store.ts";
import {
  EMBEDDING_BATCH_LIMIT, createConfiguredSkillEmbeddingProvider, createOpenAIEmbeddingProvider,
} from "./openai-provider.ts";
import { createSkillPromptRouter } from "./prompt.ts";
import { createSkillRouter } from "./router.ts";

const json = (vectors: unknown[], status = 200, statusText = "") =>
  new Response(JSON.stringify({ data: vectors.map((embedding) => ({ embedding })) }), { status, statusText, headers: { "content-type": "application/json" } });

describe("openai-compatible embedding provider", () => {
  it("posts model and input to /v1/embeddings with the key", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(json([[1, 0], [0, 1]]));
    const provider = createOpenAIEmbeddingProvider({
      url: "https://api.example.test/v1/",
      model: "embed-small",
      apiKey: "secret",
      fetch: fetchMock,
    });
    await expect(provider.embed(["alpha", "beta"])).resolves.toEqual([[1, 0], [0, 1]]);
    expect(fetchMock).toHaveBeenCalledWith("https://api.example.test/v1/embeddings", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer secret" },
      body: JSON.stringify({ model: "embed-small", input: ["alpha", "beta"] }),
      signal: expect.any(AbortSignal),
    });
  });

  it("adds /v1 when the base URL has no version suffix and sends no auth header without a key", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(json([[1, 0]]));
    const provider = createOpenAIEmbeddingProvider({ url: "http://127.0.0.1:11434", model: "nomic", fetch: fetchMock });
    await provider.embed(["alpha"]);
    expect(fetchMock.mock.calls[0]![0]).toBe("http://127.0.0.1:11434/v1/embeddings");
    expect((fetchMock.mock.calls[0]![1] as RequestInit).headers).toEqual({ "content-type": "application/json" });
  });

  it("splits long input into batches and keeps the order", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json([[1, 0], [0, 1]]))
      .mockResolvedValueOnce(json([[0.5, 0.5]]));
    const provider = createOpenAIEmbeddingProvider({
      url: "https://api.example.test/v1",
      model: "embed-small",
      batchSize: 2,
      fetch: fetchMock,
    });
    await expect(provider.embed(["a", "b", "c"])).resolves.toEqual([[1, 0], [0, 1], [0.5, 0.5]]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String((fetchMock.mock.calls[1]![1] as RequestInit).body)).input).toEqual(["c"]);
  });

  it("uses sixty-four inputs per request by default", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const count = (JSON.parse(String(init?.body)) as { input: string[] }).input.length;
      return json(Array.from({ length: count }, () => [1, 0]));
    });
    const provider = createOpenAIEmbeddingProvider({ url: "https://api.example.test", model: "embed-small", fetch: fetchMock });
    await provider.embed(Array.from({ length: EMBEDDING_BATCH_LIMIT + 1 }, (_, index) => `text ${index}`));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body)) as { input: string[] }).input).toHaveLength(EMBEDDING_BATCH_LIMIT);
  });

  it("times out a request that never answers", async () => {
    const fetchMock = vi.fn<typeof fetch>((_url, init) => new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
    }));
    const provider = createOpenAIEmbeddingProvider({ url: "https://api.example.test", model: "slow", timeoutMs: 20, fetch: fetchMock });
    await expect(provider.embed(["alpha"])).rejects.toThrow("embedding request timed out after 20ms");
  });

  it("reports the status and a short body when the request fails", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response("gateway is down", { status: 502, statusText: "Bad Gateway" }));
    const provider = createOpenAIEmbeddingProvider({ url: "https://api.example.test", model: "embed-small", fetch: fetchMock });
    await expect(provider.embed(["alpha"])).rejects.toThrow("embedding request failed (502 Bad Gateway): gateway is down");
  });

  it("rejects a response that is not JSON or has no data array", async () => {
    const notJson = createOpenAIEmbeddingProvider({
      url: "https://api.example.test",
      model: "embed-small",
      fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response("not json")),
    });
    await expect(notJson.embed(["alpha"])).rejects.toThrow("embedding response was not JSON");
    const noData = createOpenAIEmbeddingProvider({
      url: "https://api.example.test",
      model: "embed-small",
      fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ ok: true }))),
    });
    await expect(noData.embed(["alpha"])).rejects.toThrow("embedding response has no data array");
  });

  it("rejects a vector count that does not match the input", async () => {
    const provider = createOpenAIEmbeddingProvider({
      url: "https://api.example.test",
      model: "embed-small",
      fetch: vi.fn<typeof fetch>().mockResolvedValue(json([[1, 0]])),
    });
    await expect(provider.embed(["alpha", "beta"])).rejects.toThrow("embedding provider returned 1 vectors for 2 texts");
  });

  it("rejects an empty, non-finite or wrongly sized vector", async () => {
    const withRows = (rows: unknown[]) => createOpenAIEmbeddingProvider({
      url: "https://api.example.test",
      model: "embed-small",
      fetch: vi.fn<typeof fetch>().mockResolvedValue(json(rows)),
    });
    await expect(withRows([[]]).embed(["alpha"])).rejects.toThrow("vector 0 is empty or missing");
    await expect(withRows([[1, null]]).embed(["alpha"])).rejects.toThrow("vector 0 has a non-finite value");
    await expect(withRows([[1, 0], [1]]).embed(["alpha", "beta"])).rejects.toThrow("vector 1 has 1 dimensions, expected 2");
  });
});

describe("configuring the skill router's provider", () => {
  it("takes the URL and key from openaiCompat and only the model from skillRouter", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(json([[1, 0]]));
    const provider = createConfiguredSkillEmbeddingProvider({
      skillRouter: { model: "embed-small" },
      openaiCompat: { url: "https://compat.example.test/v1", key: "compat-key", model: "chat-model" },
    }, fetchMock);
    expect(provider.model).toBe("embed-small");
    await provider.embed(["alpha"]);
    expect(fetchMock).toHaveBeenCalledWith("https://compat.example.test/v1/embeddings", expect.objectContaining({
      headers: { "content-type": "application/json", authorization: "Bearer compat-key" },
      body: JSON.stringify({ model: "embed-small", input: ["alpha"] }),
    }));
  });

  it("prefers the skill router's own URL and key", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(json([[1, 0]]));
    const provider = createConfiguredSkillEmbeddingProvider({
      skillRouter: { url: "https://router.example.test", model: "embed-small", apiKey: "router-key" },
      openaiCompat: { url: "https://compat.example.test/v1", key: "compat-key" },
    }, fetchMock);
    await provider.embed(["alpha"]);
    expect(fetchMock).toHaveBeenCalledWith("https://router.example.test/v1/embeddings", expect.objectContaining({
      headers: { "content-type": "application/json", authorization: "Bearer router-key" },
    }));
  });

  it("never sends the compatibility key to the router's own endpoint", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(json([[1, 0]]));
    const provider = createConfiguredSkillEmbeddingProvider({
      skillRouter: { url: "https://router.example.test", model: "embed-small" },
      openaiCompat: { url: "https://compat.example.test/v1", key: "compat-key" },
    }, fetchMock);
    await provider.embed(["alpha"]);
    expect(fetchMock).toHaveBeenCalledWith("https://router.example.test/v1/embeddings", expect.objectContaining({
      headers: { "content-type": "application/json" },
    }));
  });

  it("keeps the word-ranking fallback when no URL or model is configured", async () => {
    const provider = createConfiguredSkillEmbeddingProvider({});
    expect(provider.model).toBe("unconfigured");
    const skills = [
      { name: "invoice-reminders", description: "Chases unpaid invoices by email." },
      { name: "pdf", description: "Reads and fills PDF files." },
    ];
    const store = createSkillIndexStore({ provider, loadBotSkills: () => skills, events: false });
    const result = await createSkillRouter({ provider, store }).route({ botId: "bot", message: "chase unpaid invoices" });
    expect(result.mode).toBe("fallback");
    expect(result.reason).toBe("provider-error");
    expect(result.pointers.map((pointer) => pointer.name)).toEqual(["invoice-reminders"]);

    const promptRouter = createSkillPromptRouter({ router: createSkillRouter({ provider, store }), store });
    await expect(promptRouter.select({ botId: "bot", message: "chase unpaid invoices" })).resolves.toEqual({
      names: ["invoice-reminders"],
      routed: true,
    });
  });
});
