import { expect, it } from "vitest";

import { VIDEO_CATALOG_FIXTURE } from "./testing/fake-openrouter-video.ts";
import { createVideoProviders, estimateVideoUsd, openrouterKeyedUrl, parseVideoCatalog, planVideo, videoGenerationReady, videoKey, videoModelId, videoProvider, type VideoModel } from "./video-generation.ts";

const catalog = parseVideoCatalog(VIDEO_CATALOG_FIXTURE)!;
const model = (id: string) => catalog.find((each) => each.id === id)!;
const usd = (id: string, clip: { seconds: number; resolution: string; aspect?: string; audio?: boolean | null }, images?: { frames: number; references: number }) =>
  estimateVideoUsd(model(id), { aspect: "16:9", audio: null, ...clip }, images);

it("reads the catalog where it arrives: cents become dollars, an automatic length is dropped, an unreadable entry is left out", () => {
  expect(parseVideoCatalog({ nope: [] })).toBeNull();
  expect(parseVideoCatalog({ data: [{ name: "no id" }, { id: "a/b", supported_durations: [-1, 8, 4], pricing_skus: { cents_per_second_output: "17", duration_seconds: "0.4", junk: "free", per_second_output: " " } }] })).toEqual([
    { id: "a/b", name: "a/b", durations: [4, 8], resolutions: [], aspects: [], frames: [], audioDefault: null, skus: { cents_per_second_output: 0.17, duration_seconds: 0.4 } },
  ] satisfies VideoModel[]);
});

it("prices every SKU shape in OpenRouter's catalog", () => {
  expect(usd("google/veo-3.1", { seconds: 8, resolution: "720p", audio: true })).toBeCloseTo(3.2);
  expect(usd("google/veo-3.1", { seconds: 8, resolution: "4K", audio: false })).toBeCloseTo(3.2);
  expect(usd("google/veo-3.1-fast", { seconds: 4, resolution: "720p", audio: false })).toBeCloseTo(0.32);
  // No without-audio SKU is listed, so silence is priced as sound, never as free.
  expect(usd("google/gemini-omni-1.2-flash", { seconds: 5, resolution: "720p", audio: false })).toBeCloseTo(0.34752);
  expect(usd("google/gemini-omni-1.2-flash", { seconds: 5, resolution: "1080p", audio: true })).toBeCloseTo(0.52128);
  expect(usd("black-forest-labs/flux-3-video", { seconds: 5, resolution: "1080p" })).toBeCloseTo(1.45);
  expect(usd("x-ai/grok-imagine-video-1.5-lite", { seconds: 10, resolution: "480p" }, { frames: 1, references: 2 })).toBeCloseTo(0.2 + 0.03);
  expect(usd("alibaba/wan-3.0", { seconds: 5, resolution: "1080p" })).toBeGreaterThan(0.5);
  // Seedance: 1280 x 720 x 24 frames x 5 s / 1024 tokens.
  expect(usd("bytedance/seedance-2.0-mini", { seconds: 5, resolution: "720p", audio: true })).toBeCloseTo(108_000 * 0.0000035);
  expect(usd("bytedance/seedance-2.5", { seconds: 5, resolution: "1080p", audio: false })).toBeCloseTo(243_000 * 0.0000117);
  expect(usd("minimax/hailuo-3", { seconds: 5, resolution: "2K" }, { frames: 0, references: 2 })).toBeCloseTo(0.65 + 0.08);
  // HeyGen's dearer long and reference rates apply from a length it does not list, so the dearest is assumed.
  expect(usd("heygen/heygen-video-1", { seconds: 10, resolution: "1080p" })).toBeCloseTo(1.05);
  expect(usd("heygen/heygen-video-1", { seconds: 10, resolution: "1080p" }, { frames: 0, references: 1 })).toBeCloseTo(1.8 + 0.04);
  expect(estimateVideoUsd({ ...model("runway/gen-4.5"), skus: { cents_per_second_output: 0.1, minimum_cents_per_generation: 0.56 } }, { seconds: 2, resolution: "720p", aspect: "16:9", audio: null })).toBe(0.56);
  expect(usd("alibaba/wan-3.0", { seconds: 5, resolution: "4K" })).toBeNull();
});

it("plans a clip for every model that takes a prompt, and says why for the rest", () => {
  const plans = catalog.map((each) => [each.id, planVideo(each, { frames: [], references: 0 })] as const);
  expect(plans.filter(([, plan]) => typeof plan === "string").map(([id]) => id)).toEqual([
    "heygen/heygen-avatar-6-turbo", "heygen/heygen-avatar-6", "black-forest-labs/flux-video-edit", "heygen/avatar-iv",
    "black-forest-labs/flux-video-upscale", "runway/aleph-2", "fixture/unpriced-1",
  ]);
  for (const [id, plan] of plans) if (typeof plan !== "string") expect(plan.usd, id).toBeGreaterThan(0);
});

it("sends the key to https openrouter.ai and its subdomains only", () => {
  for (const ok of ["https://openrouter.ai/api/v1/videos", "https://eu.openrouter.ai/api/v1/videos/a/content?index=0"]) expect(openrouterKeyedUrl(ok)?.href, ok).toBe(ok);
  for (const refused of [
    "http://openrouter.ai/api/v1/videos", "https://openrouter.ai.evil.example/x", "https://evilopenrouter.ai/x", "https://user:pass@openrouter.ai/x",
    "https://openrouter.ai@evil.example/x", "https://storage.googleapis.com/x", "file:///etc/passwd", "not a url",
  ]) expect(openrouterKeyedUrl(refused), refused).toBeNull();
});

it("picks the first connected provider when the person never chose one: OpenRouter, then Gemini, then xAI", () => {
  const [openrouter, gemini, xai] = [{ openrouter: { key: "or" } }, { imageGen: { geminiKey: "g" } }, { xai: { key: "x" } }];
  expect(videoProvider({})).toBe("openrouter");
  expect(videoGenerationReady({})).toBe(false);
  expect(videoProvider({ ...openrouter, ...gemini, ...xai })).toBe("openrouter");
  expect(videoProvider({ ...gemini, ...xai })).toBe("gemini");
  expect(videoProvider(xai)).toBe("xai");
  for (const cfg of [openrouter, gemini, xai, { openai: { key: "sk" }, ...xai }]) expect(videoGenerationReady(cfg)).toBe(true);
  // OpenAI has no video provider here, so its key alone shows no tool.
  expect(videoGenerationReady({ openai: { key: "sk" } })).toBe(false);
  expect(videoModelId(xai, createVideoProviders())).toBe("grok-imagine-video-1.5");
});

it("keeps the person's own provider whatever else is connected, and reads a model saved before there was a choice as OpenRouter's", () => {
  const all = { openrouter: { key: "or" }, tts: { geminiKey: "g" }, xai: { key: "x" } };
  expect(videoProvider({ ...all, videoGen: { provider: "xai" } })).toBe("xai");
  expect(videoGenerationReady({ openrouter: { key: "or" }, videoGen: { provider: "gemini" } })).toBe(false);
  expect(videoProvider({ xai: { key: "x" }, videoGen: { model: "google/veo-3.1" } })).toBe("openrouter");
});

it("makes each provider's clips with its own connection's key, the voice Gemini key before the image one", () => {
  const cfg = { openrouter: { key: " or " }, xai: { key: "x" }, tts: { geminiKey: "voice" }, imageGen: { geminiKey: "image", key: "openai-image" }, openai: { key: "sk" } };
  expect([videoKey(cfg, "openrouter"), videoKey(cfg, "gemini"), videoKey(cfg, "xai")]).toEqual(["or", "voice", "x"]);
  expect(videoKey({ imageGen: { geminiKey: "image" } }, "gemini")).toBe("image");
});
