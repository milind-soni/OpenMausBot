import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordEvents } from "../testing/events.ts";
import { OpenAICompatDriver } from "./openai-compat.ts";
import { TEXT_ONLY_ATTACHMENT_NOTE } from "./openai-chat-prompts.ts";

afterEach(() => { vi.unstubAllGlobals(); });

describe("OpenRouter image input", () => {
  it("sends images only to models whose OpenRouter listing takes image input", async () => {
    const directory = mkdtempSync(join(tmpdir(), "openrouter-images-"));
    const path = join(directory, "input.png");
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jBv0AAAAASUVORK5CYII=";
    writeFileSync(path, Buffer.from(png, "base64"));
    let request: RequestInit | undefined;
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/models")) return Response.json({ data: [
        { id: "text/free:free", architecture: { input_modalities: ["text"] } },
        { id: "vision/model", architecture: { input_modalities: ["text", "image"] } },
        { id: "unlisted/model" },
      ] });
      if (String(url).endsWith("/key")) return Response.json({ data: { is_free_tier: false } });
      request = init;
      return new Response('data: {"choices":[{"delta":{"content":"Seen"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } });
    }));
    const instance = await OpenAICompatDriver.create({
      instanceId: "openrouter-images", displayName: "OpenRouter", enabled: true,
      config: { url: "https://openrouter.ai/api/v1", apiKeyEnv: "TEST_KEY", model: "vision/model" },
      environment: { TEST_KEY: "secret" },
    });
    try {
      await instance.refreshModels?.();
      expect(instance.models.options.filter((model) => model.imageInput === false).map((model) => model.id))
        .toEqual(["text/free:free"]);
      for (const [index, { model, sees }] of [
        { model: "text/free:free", sees: false },
        { model: "vision/model", sees: true },
        { model: "unlisted/model", sees: true },
      ].entries()) {
        const recorder = recordEvents(instance.adapter);
        try {
          await instance.adapter.sendTurn({ threadId: `image-${index}`, text: "Describe", model,
            images: [{ path, mime: "image/png", bytes: Buffer.from(png, "base64").length }] });
          expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
          const content = JSON.parse(String(request?.body)).messages.at(-1).content;
          if (sees) expect(content).toContainEqual({ type: "image_url", image_url: { url: `data:image/png;base64,${png}` } });
          else expect(content).toEqual(expect.stringContaining("Describe\n\n"));
        } finally { recorder.stop(); }
      }
    } finally {
      await instance.dispose();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("waits for the catalog before deciding whether a named model takes images", async () => {
    const directory = mkdtempSync(join(tmpdir(), "openrouter-images-"));
    const path = join(directory, "input.png");
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jBv0AAAAASUVORK5CYII=";
    writeFileSync(path, Buffer.from(png, "base64"));
    let releaseModels!: () => void;
    let catalogRequested!: () => void;
    const modelsReady = new Promise<void>((resolve) => { releaseModels = resolve; });
    const requested = new Promise<void>((resolve) => { catalogRequested = resolve; });
    const requests: Array<RequestInit | undefined> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/models")) {
        catalogRequested();
        await modelsReady;
        return Response.json({ data: [
          { id: "text/free:free", architecture: { input_modalities: ["text"] } },
        ] });
      }
      if (String(url).endsWith("/key")) return Response.json({ data: { is_free_tier: false } });
      if (String(url).endsWith("/chat/completions")) {
        requests.push(init);
        return new Response('data: {"choices":[{"delta":{"content":"Seen"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } });
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    }));
    const instance = await OpenAICompatDriver.create({
      instanceId: "openrouter-images", displayName: "OpenRouter", enabled: true,
      config: { url: "https://openrouter.ai/api/v1", apiKeyEnv: "TEST_KEY" },
      environment: { TEST_KEY: "secret" },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      const turn = instance.adapter.sendTurn({ threadId: "image-before-catalog", text: "Describe", model: "text/free:free",
        images: [{ path, mime: "image/png", bytes: Buffer.from(png, "base64").length }] });
      await requested;
      releaseModels();
      await turn;
      expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
      expect(requests).toHaveLength(1);
      const content = JSON.parse(String(requests[0]?.body)).messages.at(-1).content;
      expect(content).toBe(`Describe\n\n${TEXT_ONLY_ATTACHMENT_NOTE}`);
    } finally {
      releaseModels();
      recorder.stop();
      await instance.dispose();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not start an image turn when the instance is disposed while the catalog loads", async () => {
    const directory = mkdtempSync(join(tmpdir(), "openrouter-images-"));
    const path = join(directory, "input.png");
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jBv0AAAAASUVORK5CYII=";
    writeFileSync(path, Buffer.from(png, "base64"));
    let releaseModels!: () => void;
    let catalogRequested!: () => void;
    const modelsReady = new Promise<void>((resolve) => { releaseModels = resolve; });
    const requested = new Promise<void>((resolve) => { catalogRequested = resolve; });
    const requests: Array<RequestInit | undefined> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/models")) {
        catalogRequested();
        await modelsReady;
        return Response.json({ data: [
          { id: "text/free:free", architecture: { input_modalities: ["text"] } },
        ] });
      }
      if (String(url).endsWith("/key")) return Response.json({ data: { is_free_tier: false } });
      if (String(url).endsWith("/chat/completions")) {
        requests.push(init);
        return new Response('data: {"choices":[{"delta":{"content":"Seen"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } });
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    }));
    const instance = await OpenAICompatDriver.create({
      instanceId: "openrouter-images", displayName: "OpenRouter", enabled: true,
      config: { url: "https://openrouter.ai/api/v1", apiKeyEnv: "TEST_KEY" },
      environment: { TEST_KEY: "secret" },
    });
    try {
      const turn = instance.adapter.sendTurn({ threadId: "disposed-before-catalog", text: "Describe", model: "text/free:free",
        images: [{ path, mime: "image/png", bytes: Buffer.from(png, "base64").length }] });
      await requested;
      const outcome = expect(turn).rejects.toThrow(/disposed/);
      await instance.dispose();
      releaseModels();
      await outcome;
      expect(requests).toEqual([]);
    } finally {
      releaseModels();
      await instance.dispose();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
