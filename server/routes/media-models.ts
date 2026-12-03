// What the person can make right now, from every key they connected: the media router's choices, and GET /api/media/models.
// Nothing is made and no key leaves the server.
import { IMAGE_MODEL_CHOICES } from "../../shared/image-generation.ts";
import { MEDIA_CONNECTIONS } from "../../shared/media-connections.ts";
import type { ClipModelChoice, MediaModelChoice, MediaModels } from "../../shared/media-models.ts";
import { VIDEO_PROVIDERS, type VideoProvider } from "../../shared/video-generation.ts";
import { createOpenRouterModelCatalog } from "../decider/openrouter-models.ts";
import { imageProviderKey, imageProviderName, type ImageCredentials } from "../image-generation.ts";
import { planVideo, videoKey, type VideoCredentials, type VideoModel, type VideoProviders } from "../video-generation.ts";
import { modelgoImageModels } from "./image-settings.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface ImageListing {
  /** OpenRouter's live image catalog, its curated models first. */
  openrouterImages: () => Promise<{ models: ReadonlyArray<{ id: string; name: string }> }>;
  /** The image models a ModelGo key may call that ModelGo makes images with here; null when ModelGo could not be asked. */
  modelgoImages: (key: string) => Promise<string[] | null>;
}

/** Each image model of every provider whose key is connected, in MEDIA_CONNECTIONS' order. */
export async function imageModels(cfg: ImageCredentials, listing: ImageListing): Promise<MediaModelChoice[]> {
  const lists = await Promise.all(MEDIA_CONNECTIONS.map(async (provider) => {
    const key = imageProviderKey(cfg, provider);
    if (!key) return [];
    const listed = provider === "openrouter" ? (await listing.openrouterImages()).models
      : provider === "modelgo" ? (await listing.modelgoImages(key))?.map((id) => ({ id, name: id })) ?? IMAGE_MODEL_CHOICES.modelgo
      : IMAGE_MODEL_CHOICES[provider];
    return listed.map(({ id, name }) => ({ provider, providerName: imageProviderName(provider), model: id, label: name }));
  }));
  return lists.flat();
}

/** Each video model of every provider whose key is connected, from the provider's own catalog, in VIDEO_PROVIDERS' order. */
export async function videoModels(cfg: VideoCredentials, providers: VideoProviders): Promise<Array<{ provider: VideoProvider; model: VideoModel }>> {
  const lists = await Promise.all(VIDEO_PROVIDERS.map(async (provider) => {
    const key = videoKey(cfg, provider);
    return key ? (await providers[provider].catalog(key) ?? []).map((model) => ({ provider, model })) : [];
  }));
  return lists.flat();
}

async function clipModels(cfg: VideoCredentials, providers: VideoProviders): Promise<ClipModelChoice[]> {
  // A model whose clip cannot be priced is never offered.
  return (await videoModels(cfg, providers)).flatMap(({ provider, model }) => {
    const plan = planVideo(model, { frames: [], references: 0 });
    return typeof plan === "string" ? [] : [{ provider, providerName: providers[provider].name, model: model.id, label: model.name, seconds: plan.seconds, usd: plan.usd }];
  });
}

export async function mediaModels(cfg: ImageCredentials & VideoCredentials, deps: ImageListing & { providers: VideoProviders }): Promise<MediaModels> {
  const [images, videos] = await Promise.all([imageModels(cfg, deps), clipModels(cfg, deps.providers)]);
  return { images, videos };
}

export function createMediaModelRoutes(deps: { config: () => ImageCredentials & VideoCredentials; providers: VideoProviders; fetch?: typeof fetch }): RouteHandler {
  const openrouter = createOpenRouterModelCatalog({ fetch: deps.fetch, output: "image", curated: IMAGE_MODEL_CHOICES.openrouter });
  return async ({ res, path, method, json }) => {
    if (path !== "/api/media/models" || method !== "GET") return PASS;
    res.setHeader("cache-control", "no-store");
    return json(res, 200, await mediaModels(deps.config(), {
      providers: deps.providers, openrouterImages: () => openrouter.load(), modelgoImages: (key) => modelgoImageModels(deps.fetch ?? fetch, key),
    }));
  };
}
