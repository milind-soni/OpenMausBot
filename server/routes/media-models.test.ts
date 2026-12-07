import { afterEach, describe, expect, it } from "vitest";

import { IMAGE_MODEL_CHOICES } from "../../shared/image-generation.ts";
import { fakeModelgo } from "../testing/fake-modelgo.ts";
import { startFakeOpenRouterVideo, type FakeOpenRouterVideo } from "../testing/fake-openrouter-video.ts";
import { createVideoProviders } from "../video-generation.ts";
import { modelgoImageModels } from "./image-settings.ts";
import { createMediaModelRoutes, mediaModels } from "./media-models.ts";
import { PASS } from "./table.ts";

let openrouter: FakeOpenRouterVideo;
afterEach(() => openrouter?.stop());

async function setup() {
  openrouter = await startFakeOpenRouterVideo();
  const modelgo = fakeModelgo();
  modelgo.script.models.push({ id: "mystery-image", output_modalities: ["image"] });
  const route: typeof fetch = (input, init) => new URL(input instanceof Request ? input.url : String(input)).hostname.endsWith("openrouter.ai")
    ? openrouter.fetch(input, init) : modelgo.fetch(input, init);
  const deps = { providers: createVideoProviders(route), openrouterImages: async () => ({ models: IMAGE_MODEL_CHOICES.openrouter.slice(0, 2) }), modelgoImages: (key: string) => modelgoImageModels(route, key) };
  return { modelgo, route, deps, list: (cfg: Parameters<typeof mediaModels>[0]) => mediaModels(cfg, deps) };
}

describe("the image and video models the chat's menu offers", () => {
  it("offers nothing without a key, and asks no provider", async () => {
    const t = await setup();
    expect(await t.list({})).toEqual({ images: [], videos: [] });
    expect([...openrouter.requests, ...t.modelgo.requests]).toEqual([]);
  });

  it("offers a provider's image models once its key is connected, whichever provider it is", async () => {
    const t = await setup();
    const openai = await t.list({ openai: { key: "sk-openai" } });
    expect(openai.images.map((choice) => choice.model)).toEqual(IMAGE_MODEL_CHOICES.openai.map((choice) => choice.id));
    expect(openai.images[2]).toEqual({ provider: "openai", providerName: "OpenAI", model: "gpt-image-2", label: "GPT Image 2" });
    expect(openai.videos).toEqual([]);
    const gemini = await t.list({ tts: { geminiKey: "AIza-gemini" } });
    expect(gemini.images.map((choice) => [choice.providerName, choice.model])).toEqual([["Gemini", "gemini-2.5-flash-image"], ["Gemini", "gemini-3.1-flash-image"], ["Gemini", "gemini-3-pro-image"]]);
    const xai = await t.list({ xai: { key: "xai-secret" } });
    expect(xai.images.map((choice) => choice.model)).toEqual(["grok-imagine-image-2.0"]);
    const routed = await t.list({ openrouter: { key: "sk-or-v1-secret" } });
    expect(routed.images.map((choice) => choice.model)).toEqual(["google/gemini-2.5-flash-image", "google/gemini-3.1-flash-image"]);
  });

  it("offers the ModelGo image models its key lists that ModelGo makes images with here", async () => {
    const t = await setup();
    const { images } = await t.list({ modelgo: { key: "mg-secret" } });
    expect(images.map((choice) => choice.model)).toEqual(["gpt-image-2", "doubao-seedream-5.0-pro", "gemini-3-pro-image", "gemini-3.1-flash-image", "unified-image-1"]);
    expect(images.every((choice) => choice.provider === "modelgo" && choice.providerName === "ModelGo")).toBe(true);
    expect(t.modelgo.requests.filter((request) => request.keyed).map((request) => `${request.host}${request.path}`)).toEqual(["api.modelgo.ai/v1/models", "api.modelgo.ai/v1/models"]);
    expect(t.modelgo.requests.filter((request) => request.host === "modelgo-web-api.modelgo.ai").every((request) => !request.keyed)).toBe(true);
  });

  it("prices each model's default clip: its shortest length from 5 s, landscape, 720p or the nearest", async () => {
    const t = await setup();
    const { videos } = await t.list({ openrouter: { key: "sk-or-v1-secret" }, modelgo: { key: "mg-secret" }, xai: { key: "xai-secret" } });
    expect(videos.find((choice) => choice.model === "google/gemini-omni-1.2-flash")).toEqual({
      provider: "openrouter", providerName: "OpenRouter", model: "google/gemini-omni-1.2-flash", label: expect.stringContaining("Gemini"),
      seconds: 5, usd: expect.closeTo(0.3475, 4),
    });
    expect(videos.find((choice) => choice.model === "veo-3.1-lite")).toMatchObject({ provider: "modelgo", seconds: 6, usd: expect.closeTo(0.3048, 4) });
    expect(videos.find((choice) => choice.model === "grok-imagine-video-1.5")).toMatchObject({ provider: "xai", providerName: "xAI" });
    expect(videos.map((choice) => choice.model)).not.toContain("runway/aleph-2");
    expect(videos.map((choice) => choice.model)).not.toContain("wan3.0-video");
    expect(videos.every((choice) => choice.usd > 0 && choice.seconds >= 5)).toBe(true);
    expect([...openrouter.requests, ...t.modelgo.requests].filter((request) => request.method === "POST")).toEqual([]);
  });

  it("answers GET /api/media/models and nothing else", async () => {
    const t = await setup();
    const handler = createMediaModelRoutes({ config: () => ({ xai: { key: "xai-secret" } }), providers: t.deps.providers, fetch: t.route });
    let sent: unknown;
    const res = { setHeader: () => res } as never;
    const json = ((_res: unknown, status: number, body: unknown) => { sent = { status, body }; }) as never;
    await handler({ req: {} as never, res, path: "/api/media/models", method: "GET", json, readBody: async () => null } as never);
    expect(sent).toMatchObject({ status: 200, body: { images: [{ provider: "xai", model: "grok-imagine-image-2.0" }] } });
    expect(await handler({ req: {} as never, res, path: "/api/media/models", method: "POST", json, readBody: async () => null } as never)).toBe(PASS);
  });
});
