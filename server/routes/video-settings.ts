// The answer is a verdict, never the key and never the provider's body; nothing here makes a clip.
import { VIDEO_DAILY_USD_DEFAULT, VIDEO_MAX_PER_TURN_DEFAULT, type VideoModelList, type VideoProviderTest } from "../../shared/video-generation.ts";
import { checkProviderKey } from "../provider-key-check.ts";
import { planVideo, videoGenerationReady, videoProvider, type VideoCredentials, type VideoProviders } from "../video-generation.ts";
import { PASS, type RouteHandler } from "./table.ts";

const chosenModel = (cfg: VideoCredentials, providers: VideoProviders) => cfg.videoGen?.model?.trim() || providers[videoProvider(cfg)].defaultModel;

/** Public settings describe availability without returning the provider's key. */
export function videoGenStatus(cfg: VideoCredentials, providers: VideoProviders) {
  return {
    provider: videoProvider(cfg),
    model: chosenModel(cfg, providers),
    ready: videoGenerationReady(cfg, providers),
    maxPerTurn: cfg.videoGen?.maxPerTurn ?? VIDEO_MAX_PER_TURN_DEFAULT,
    dailyUsd: cfg.videoGen?.dailyUsd ?? VIDEO_DAILY_USD_DEFAULT,
  };
}

/** The models generate_video can use, each with what a second costs at 720p (or the model's nearest size) with its usual sound. */
export async function videoModelList(cfg: VideoCredentials, providers: VideoProviders): Promise<VideoModelList> {
  const provider = videoProvider(cfg);
  const catalog = await providers[provider].catalog();
  if (!catalog) return { source: "builtin", models: [{ id: providers[provider].defaultModel, name: providers[provider].defaultModel, usdPerSecond: null }] };
  return {
    source: provider,
    models: catalog.flatMap((model) => {
      const plan = planVideo(model, { frames: [], references: 0 });
      return typeof plan === "string" ? [] : [{ id: model.id, name: model.name, usdPerSecond: plan.usd / plan.seconds }];
    }),
  };
}

export async function testVideoProvider(cfg: VideoCredentials, providers: VideoProviders, fetchImpl: typeof fetch = fetch): Promise<VideoProviderTest> {
  const entry = providers[videoProvider(cfg)];
  const key = entry.key(cfg);
  if (!key) return { ok: false, reason: "no_key" };
  const verdict = await checkProviderKey({ provider: videoProvider(cfg), key }, fetchImpl);
  if (!verdict.ok) return { ok: false, reason: verdict.reason };
  const catalog = await entry.catalog();
  // No catalog leaves the model unchecked: never answer that it is there.
  if (!catalog) return { ok: false, reason: "unreachable" };
  const model = chosenModel(cfg, providers);
  if (!catalog.some((each) => each.id === model)) return { ok: false, reason: "model_missing", model };
  return { ok: true, ...(verdict.freeTier !== undefined ? { freeTier: verdict.freeTier } : {}) };
}

export function createVideoSettingsRoutes(deps: { config: () => VideoCredentials; providers: VideoProviders; fetch?: typeof fetch }): RouteHandler {
  return async ({ res, path, method, json }) => {
    if (path === "/api/videos/models" && method === "GET") {
      res.setHeader("cache-control", "no-store");
      return json(res, 200, await videoModelList(deps.config(), deps.providers));
    }
    if (path !== "/api/videos/test" || method !== "POST") return PASS;
    res.setHeader("cache-control", "no-store");
    return json(res, 200, await testVideoProvider(deps.config(), deps.providers, deps.fetch));
  };
}
