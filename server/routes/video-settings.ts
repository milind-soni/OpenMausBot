// The answer is a verdict, never the key and never the provider's body; nothing here makes a clip.
import { z } from "zod";

import { VIDEO_DAILY_USD_DEFAULT, VIDEO_MAX_PER_TURN_DEFAULT, VIDEO_PROVIDERS, type VideoModelList, type VideoProvider, type VideoProviderTest } from "../../shared/video-generation.ts";
import { checkProviderKey, type ProviderKeyKind } from "../provider-key-check.ts";
import { connectionStatus } from "../media-connections.ts";
import { modelgoOffers } from "../modelgo-media.ts";
import { planVideo, videoChosenInSettings, videoGenerationReady, videoKey, videoModelFor, videoModelId, videoProvider, type VideoCredentials, type VideoProviders } from "../video-generation.ts";
import { GEMINI_OPENAI_BASE } from "./image-settings.ts";
import { PASS, type RouteHandler } from "./table.ts";

/** Gemini's key is checked on Google's OpenAI-compatible route, as for images. */
const KEY_CHECKS: Record<VideoProvider, { provider: ProviderKeyKind; url?: string }> = {
  openrouter: { provider: "openrouter" }, gemini: { provider: "openaiCompat", url: GEMINI_OPENAI_BASE }, xai: { provider: "xai" }, modelgo: { provider: "modelgo" },
};

/** Public settings describe availability without returning the provider's key. */
export function videoGenStatus(cfg: VideoCredentials, providers: VideoProviders) {
  return {
    provider: videoProvider(cfg),
    model: videoModelId(cfg, providers),
    ready: videoGenerationReady(cfg),
    auto: !videoChosenInSettings(cfg),
    connections: connectionStatus(cfg),
    maxPerTurn: cfg.videoGen?.maxPerTurn ?? VIDEO_MAX_PER_TURN_DEFAULT,
    dailyUsd: cfg.videoGen?.dailyUsd ?? VIDEO_DAILY_USD_DEFAULT,
  };
}

/** The models generate_video can use, each with what a second costs at 720p (or the model's nearest size) with its usual sound. */
export async function videoModelList(cfg: VideoCredentials, providers: VideoProviders): Promise<VideoModelList> {
  const provider = videoProvider(cfg);
  const catalog = await providers[provider].catalog(videoKey(cfg, provider));
  if (!catalog) return { source: "builtin", models: [{ id: providers[provider].defaultModel, name: providers[provider].defaultModel, usdPerSecond: null }] };
  return {
    source: provider,
    models: catalog.flatMap((model) => {
      const plan = planVideo(model, { frames: [], references: 0 });
      return typeof plan === "string" ? [] : [{ id: model.id, name: model.name, usdPerSecond: plan.usd / plan.seconds }];
    }),
  };
}

/** `chosen`: one connection's key, as Automatic's cards test it; else the provider Settings use. */
export async function testVideoProvider(cfg: VideoCredentials, providers: VideoProviders, fetchImpl: typeof fetch = fetch, chosen?: VideoProvider): Promise<VideoProviderTest> {
  const provider = chosen ?? videoProvider(cfg);
  const entry = providers[provider];
  const key = videoKey(cfg, provider);
  if (!key) return { ok: false, reason: "no_key" };
  const verdict = await checkProviderKey({ ...KEY_CHECKS[provider], key }, fetchImpl);
  if (!verdict.ok) return { ok: false, reason: verdict.reason };
  const catalog = await entry.catalog(key);
  // No catalog leaves the model unchecked: never answer that it is there.
  if (!catalog) return { ok: false, reason: "unreachable" };
  const model = videoModelFor(catalog, entry, cfg.videoGen?.model?.trim());
  if (!model) return { ok: false, reason: "model_missing", model: videoModelId(cfg, providers) };
  if (provider === "modelgo") {
    const offer = await modelgoOffers(fetchImpl, key, model.id, ["modelgo_videos", "content_generation"]);
    if (offer === "protocol_missing") return { ok: false, reason: "protocol_missing", model: model.id };
    if (offer !== "offered") return { ok: false, reason: offer };
  }
  return { ok: true, ...(verdict.freeTier !== undefined ? { freeTier: verdict.freeTier } : {}) };
}

export function createVideoSettingsRoutes(deps: { config: () => VideoCredentials; providers: VideoProviders; fetch?: typeof fetch }): RouteHandler {
  return async ({ req, res, path, method, json, readBody }) => {
    if (path === "/api/videos/models" && method === "GET") {
      res.setHeader("cache-control", "no-store");
      return json(res, 200, await videoModelList(deps.config(), deps.providers));
    }
    if (path !== "/api/videos/test" || method !== "POST") return PASS;
    const asked = z.object({ provider: z.enum(VIDEO_PROVIDERS).optional() }).nullable().safeParse(await readBody(req, 8192));
    if (!asked.success) return json(res, 400, { error: `provider must be one of ${VIDEO_PROVIDERS.join(", ")}` });
    res.setHeader("cache-control", "no-store");
    return json(res, 200, await testVideoProvider(deps.config(), deps.providers, deps.fetch, asked.data?.provider));
  };
}
