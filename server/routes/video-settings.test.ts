import { afterEach, expect, it } from "vitest";

import { startFakeOpenRouterVideo, type FakeOpenRouterVideo } from "../testing/fake-openrouter-video.ts";
import { fakeModelgo } from "../testing/fake-modelgo.ts";
import { createVideoProviders } from "../video-generation.ts";
import { testVideoProvider, videoGenStatus, videoModelList } from "./video-settings.ts";

let fake: FakeOpenRouterVideo;
afterEach(() => fake?.stop());
const start = async () => { fake = await startFakeOpenRouterVideo(); return createVideoProviders(fake.fetch); };
const KEYED = { openrouter: { key: "sk-or-v1-secret" } };

it("lists the models that can make a clip from a prompt, with a second's price at 720p", async () => {
  const list = await videoModelList({}, await start());
  expect(list.source).toBe("openrouter");
  expect(list.models).toHaveLength(24);
  expect(list.models.find((model) => model.id === "google/gemini-omni-1.2-flash")).toEqual({ id: "google/gemini-omni-1.2-flash", name: expect.stringContaining("Gemini"), usdPerSecond: 0.069504 });
  expect(list.models.map((model) => model.id)).not.toContain("runway/aleph-2");
});

it("offers only the default model, unpriced, when the catalog cannot be loaded", async () => {
  const providers = await start();
  fake.script.catalogStatus = 500;
  expect(await videoModelList({}, providers)).toEqual({ source: "builtin", models: [{ id: "google/gemini-omni-1.2-flash", name: "google/gemini-omni-1.2-flash", usdPerSecond: null }] });
});

it("tests the key and the chosen model without making a clip", async () => {
  const providers = await start();
  expect(await testVideoProvider({}, providers, fake.fetch)).toEqual({ ok: false, reason: "no_key" });
  expect(await testVideoProvider(KEYED, providers, fake.fetch)).toEqual({ ok: true, freeTier: false });
  expect(await testVideoProvider({ ...KEYED, videoGen: { model: "acme/gone" } }, providers, fake.fetch)).toEqual({ ok: false, reason: "model_missing", model: "acme/gone" });
  expect(fake.requests.filter((request) => request.method === "POST")).toEqual([]);
  expect(fake.requests.filter((request) => request.keyed).map((request) => `${request.host}${request.path}`)).toEqual(["openrouter.ai/api/v1/key", "openrouter.ai/api/v1/key"]);
});

it("describes the settings without the key", () => {
  const status = videoGenStatus({ ...KEYED, videoGen: { dailyUsd: 5 } }, createVideoProviders());
  expect(status).toEqual({
    provider: "openrouter", model: "google/gemini-omni-1.2-flash", ready: true, auto: true, maxPerTurn: 12, dailyUsd: 5,
    connections: { openai: false, gemini: false, openrouter: true, xai: false, modelgo: false },
  });
  expect(videoGenStatus({}, createVideoProviders()).ready).toBe(false);
  expect(JSON.stringify(status)).not.toContain("secret");
});

it("lists Gemini's and xAI's own models with their listed price, and tests their key without making a clip", async () => {
  const providers = await start();
  expect(await videoModelList({ tts: { geminiKey: "gemini-secret" } }, providers)).toEqual({ source: "gemini", models: [{ id: "gemini-omni-1.2-flash", name: "Gemini Omni 1.2 Flash", usdPerSecond: 0.07 }] });
  expect(await videoModelList({ xai: { key: "xai-secret" } }, providers)).toEqual({ source: "xai", models: [
    { id: "grok-imagine-video-1.5", name: "Grok Imagine Video 1.5", usdPerSecond: 0.08 },
    { id: "grok-imagine-video-1.5-lite", name: "Grok Imagine Video 1.5 Lite", usdPerSecond: 0.02 },
    { id: "grok-imagine-video", name: "Grok Imagine Video", usdPerSecond: 0.05 },
  ] });
  const asked: string[] = [];
  const check: typeof fetch = async (input, init) => {
    asked.push(`${String(input)} ${new Headers(init?.headers).get("authorization")}`);
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  };
  expect(await testVideoProvider({ imageGen: { geminiKey: "gemini-secret" } }, providers, check)).toEqual({ ok: true });
  expect(await testVideoProvider({ xai: { key: "xai-secret" }, videoGen: { provider: "xai", model: "grok-imagine-video-9" } }, providers, check)).toEqual({ ok: false, reason: "model_missing", model: "grok-imagine-video-9" });
  expect(asked).toEqual(["https://generativelanguage.googleapis.com/v1beta/openai/models Bearer gemini-secret", "https://api.x.ai/v1/models Bearer xai-secret"]);
});

it("lists the video models a ModelGo key may call on an API clips are made with, priced by the second, and tests that ModelGo offers the model there, without making a clip", async () => {
  const fake = fakeModelgo();
  const providers = createVideoProviders(fake.fetch);
  const cfg = { modelgo: { key: "modelgo-secret" }, videoGen: { provider: "modelgo" as const } };
  expect(await videoModelList(cfg, providers)).toEqual({ source: "modelgo", models: [
    { id: "veo-3.1-lite", name: "Google: Veo 3.1 Lite", usdPerSecond: expect.closeTo(0.0508) },
    { id: "minimax-h3", name: "MiniMax: MiniMax H3", usdPerSecond: expect.closeTo(0.0758) },
    { id: "wan2.7-t2v", name: "wan2.7-t2v", usdPerSecond: expect.closeTo(0.0909) },
    { id: "heygen-video-1", name: "HeyGen: HeyGen Video", usdPerSecond: expect.closeTo(0.0365) },
    { id: "unified-video-1", name: "Made up: Unified Video", usdPerSecond: expect.closeTo(0.05) },
  ] });
  expect(await videoModelList({ videoGen: { provider: "modelgo" } }, providers)).toEqual({ source: "builtin", models: [{ id: "veo-3.1-lite", name: "veo-3.1-lite", usdPerSecond: null }] });
  expect(await testVideoProvider(cfg, providers, fake.fetch)).toEqual({ ok: true });
  fake.script.endpoints = { status: 200, body: { data: { endpoints: [{ protocol: "modelgo_videos" }] } } };
  expect(await testVideoProvider(cfg, providers, fake.fetch)).toEqual({ ok: true });
  fake.script.endpoints = { status: 200, body: { data: { endpoints: [{ protocol: "openai_video" }] } } };
  expect(await testVideoProvider(cfg, providers, fake.fetch)).toEqual({ ok: false, reason: "protocol_missing", model: "veo-3.1-lite" });
  expect(await testVideoProvider({ ...cfg, videoGen: { provider: "modelgo", model: "kling-9" } }, providers, fake.fetch)).toEqual({ ok: false, reason: "model_missing", model: "kling-9" });
  expect(fake.requests.filter((request) => request.method !== "GET")).toEqual([]);
  expect(new Set(fake.requests.filter((request) => request.keyed).map((request) => request.host))).toEqual(new Set(["api.modelgo.ai"]));
  expect(videoGenStatus(cfg, providers)).toMatchObject({ provider: "modelgo", model: "veo-3.1-lite", ready: true });
});
