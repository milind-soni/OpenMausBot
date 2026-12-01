import { afterEach, expect, it } from "vitest";

import { startFakeOpenRouterVideo, type FakeOpenRouterVideo } from "../testing/fake-openrouter-video.ts";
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
  expect(status).toEqual({ provider: "openrouter", model: "google/gemini-omni-1.2-flash", ready: true, maxPerTurn: 12, dailyUsd: 5 });
  expect(videoGenStatus({}, createVideoProviders()).ready).toBe(false);
});
