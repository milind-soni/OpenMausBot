// Picks the model an image or clip is made with when neither the bot nor the person named one: from the models the person's
// connected keys make right now, by what the tool call asks for. Nobody is asked; the card and the tool's answer name the model.
//
// The tables are ranks, best first, as judged on 2026-12-02 from the providers' model pages and the prices their catalogs list.
// A model the tables do not name ranks after every one they do, in the order its provider lists it. One model offered by
// several providers ranks once, at its maker's own key when that is connected, else on OpenRouter, then ModelGo.
import { IMAGE_MODEL_CHOICES } from "../shared/image-generation.ts";
import type { VideoProvider } from "../shared/video-generation.ts";
import { createOpenRouterModelCatalog } from "./decider/openrouter-models.ts";
import type { ImageCredentials, ImageSlot } from "./image-generation.ts";
import { imageModels, videoModels } from "./routes/media-models.ts";
import { modelgoImageModels } from "./routes/image-settings.ts";
import type { MediaModelChoice } from "../shared/media-models.ts";
import { planVideo, type VideoAsk, type VideoCredentials, type VideoModel, type VideoProviders, type VideoSettings } from "./video-generation.ts";

/** A model's id without its reseller's prefix and with the version punctuation providers spell differently, so one model on
 * several providers is one family: "google/gemini-3.1-flash-image" and "gemini-3.1-flash-image" are "gemini-3-1-flash-image". */
export function modelFamily(id: string): string {
  return (id.split("/").pop() ?? id).toLowerCase().replace(/^doubao-/, "").replaceAll(".", "-");
}

/** The provider that makes a family itself: its key is preferred over a reseller's. */
function maker(family: string): string | undefined {
  if (family.startsWith("gpt-image")) return "openai";
  if (family.startsWith("gemini-") || family.startsWith("veo-")) return "gemini";
  if (family.startsWith("grok-")) return "xai";
  return undefined;
}

/** Words to set in the picture: GPT Image 2 renders text, layouts and UI most reliably; Nano Banana Pro is next. */
export const IMAGE_TEXT = ["gpt-image-2", "gpt-image-2-6-sunburst", "gpt-image-2-6-flare", "gemini-3-pro-image", "gemini-3-1-flash-image", "seedream-5-0-pro",
  "qwen-image-3", "gpt-image-1", "flux-3-image", "grok-imagine-image-2-0", "gemini-2-5-flash-image", "gpt-image-1-mini"];
/** References, products, people and characters: Nano Banana Pro keeps a face or a product most faithfully from references,
 * Nano Banana 2 nearly as well and faster, then GPT Image 2. */
export const IMAGE_LIKENESS = ["gemini-3-pro-image", "gemini-3-1-flash-image", "gpt-image-2", "gemini-2-5-flash-image", "seedream-5-0-pro", "gpt-image-2-6-sunburst",
  "gpt-image-2-6-flare", "flux-3-image", "qwen-image-3", "grok-imagine-image-2-0", "gpt-image-1", "gpt-image-1-mini"];
/** Everything else: Nano Banana 2 is quick and strong for its price, GPT Image 2 next, Nano Banana Pro (slower, dearer)
 * after, then the other makers' current models, then the older ones. */
export const IMAGE_GENERAL = ["gemini-3-1-flash-image", "gpt-image-2", "gemini-3-pro-image", "grok-imagine-image-2-0", "seedream-5-0-pro", "flux-3-image",
  "qwen-image-3", "gemini-2-5-flash-image", "gpt-image-2-6-sunburst", "gpt-image-2-6-flare", "gpt-image-1", "gpt-image-1-mini"];
/** A markup edit or an animated GIF: only GPT-Image-2.6 on OpenAI's own API makes them here (image-generation.ts). */
export const IMAGE_EDIT = ["gpt-image-2-6-sunburst", "gpt-image-2-6-flare"];

/** Clips, a row a tier: within one the cheaper clip wins. Veo 3.1 Lite (720p with sound, $0.05/s) and Gemini Omni 1.2 Flash
 * ($0.07/s, 3 to 15 s) are the best value; then the strong mid-priced models; then the dear or specialised ones (Veo 3.1 at
 * $0.40/s, Seedance 2.5, Runway, HeyGen's presenter model). */
export const VIDEO_GENERAL = [
  ["veo-3-1-lite", "gemini-omni-1-2-flash"],
  ["veo-3-1-fast", "grok-imagine-video-1-5", "seedance-2-0-mini", "wan-3-0", "wan2-7-t2v", "minimax-h3", "hailuo-3", "gemini-omni-1-1-flash"],
  ["veo-3-1", "seedance-2-0", "seedance-2-0-fast", "seedance-2-5", "seedance-2-5-flash", "flux-3-video", "gen-4-5", "hailuo-3-max", "hailuo-2-3",
    "wan-3-0-prime", "heygen-video-1", "happyhorse-1-1", "happyhorse-1-0", "grok-imagine-video", "grok-imagine-video-1-5-lite"],
];
/** Someone talking or sound asked for: models that make speech with the picture, lip sync included. Veo 3.1 and Gemini Omni
 * first, then HeyGen's presenter model and the others whose catalog says they make sound. */
export const VIDEO_SPEECH = [
  ["veo-3-1-lite", "veo-3-1-fast", "gemini-omni-1-2-flash"],
  ["veo-3-1", "heygen-video-1", "seedance-2-0-mini", "seedance-2-0", "grok-imagine-video-1-5", "wan-3-0", "gemini-omni-1-1-flash"],
];
/** Families that make sound though their catalog does not say so. */
const SOUND_FAMILIES = /^(veo-3|gemini-omni|heygen-video)/;

const QUOTED = /["“][^"”\n]{1,120}["”]/;
const TEXT_WORDS = /\b(text|typograph\w*|fonts?|lettering|letters|logos?|wordmarks?|posters?|flyers?|banners?|headlines?|signs?|signage|labels?|menus?|infographics?|diagrams?|charts?|ui|ux|interfaces?|screens?|screenshots?|mock-?ups?|wireframes?|dashboards?|websites?|landing pages?|slides?|captions?|titles?|thumbnails?|business cards?|invitations?|certificates?|comic strips?|speech bubbles?)\b/i;
const LIKENESS_WORDS = /\b(products?|packshots?|packaging|people|persons?|portraits?|faces?|characters?|selfies?|headshots?|models? wearing|same (?:person|character|face|product|outfit)|consistent|likeness)\b/i;
const SPEECH_WORDS = /\b(talk(?:s|ing)?|speak(?:s|ing)?|says?|saying|said|dialog(?:ue)?s?|conversations?|interviews?|narrat\w*|voice-?overs?|lip-?sync\w*|sings?|singing|monologues?|presenters?|podcasts?|announc\w*)\b/i;

export type ImageIntent = "text" | "likeness" | "general";

export function imageIntent(prompt: string, references: number): ImageIntent {
  if (QUOTED.test(prompt) || TEXT_WORDS.test(prompt)) return "text";
  return references > 0 || LIKENESS_WORDS.test(prompt) ? "likeness" : "general";
}

export interface ImageRouteAsk {
  prompt: string;
  references: number;
  /** A markup edit or an animated GIF. */
  editOrGif: boolean;
  /** The provider the bot named: only its models. */
  provider?: string;
}

/** The connected image models to try, best first. */
export function rankImages(choices: readonly MediaModelChoice[], ask: ImageRouteAsk): ImageSlot[] {
  const table = ask.editOrGif ? IMAGE_EDIT : { text: IMAGE_TEXT, likeness: IMAGE_LIKENESS, general: IMAGE_GENERAL }[imageIntent(ask.prompt, ask.references)];
  const rank = (family: string) => table.includes(family) ? table.indexOf(family) : table.length;
  return choices
    .filter((choice) => (!ask.provider || choice.provider === ask.provider) && (!ask.editOrGif || (choice.provider === "openai" && IMAGE_EDIT.includes(modelFamily(choice.model)))))
    .map((choice, order) => ({ choice, order, family: modelFamily(choice.model) }))
    .sort((a, b) => rank(a.family) - rank(b.family) || Number(maker(a.family) !== a.choice.provider) - Number(maker(b.family) !== b.choice.provider) || a.order - b.order)
    .map(({ choice }) => ({ provider: choice.provider as ImageSlot["provider"], model: choice.model }));
}

export interface RoutedClip {
  provider: VideoProvider;
  settings: VideoSettings;
}

export interface VideoRouteAsk extends VideoAsk {
  prompt: string;
  /** The model the bot named: only that model, on any provider that offers it. */
  model?: string;
}

const lexical = (a: readonly number[], b: readonly number[]): number => {
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return a[index]! - b[index]!;
  return 0;
};
const makesSound = (model: VideoModel) => model.audioDefault === true || SOUND_FAMILIES.test(modelFamily(model.id));

/** The connected video models that can make this clip at a known price, best first. */
export function rankVideos(models: ReadonlyArray<{ provider: VideoProvider; model: VideoModel }>, ask: VideoRouteAsk): RoutedClip[] {
  const named = ask.model ? modelFamily(ask.model) : undefined;
  const speech = ask.audio === true || QUOTED.test(ask.prompt) || SPEECH_WORDS.test(ask.prompt);
  const table = speech ? VIDEO_SPEECH : VIDEO_GENERAL;
  const seconds = ask.seconds ?? 5;
  const priced = models.flatMap(({ provider, model }, order) => {
    if (named && modelFamily(model.id) !== named) return [];
    const settings = planVideo(model, ask);
    return typeof settings === "string" ? [] : [{ provider, model, settings, order, family: modelFamily(model.id) }];
  });
  // The cheapest offer of a family sets its price, so one model on two providers ranks once, at that price.
  const familyPrice = new Map<string, number>();
  for (const each of priced) familyPrice.set(each.family, Math.min(familyPrice.get(each.family) ?? Infinity, each.settings.usd));
  const tier = (family: string) => {
    const row = table.findIndex((models) => models.includes(family));
    return row < 0 ? table.length : row;
  };
  const score = (each: (typeof priced)[number]) => [
    Number(speech && !makesSound(each.model)),
    Number(seconds > 8 && (each.model.durations.at(-1) ?? 0) < seconds),
    tier(each.family),
    familyPrice.get(each.family)!,
    Number(maker(each.family) !== each.provider),
    each.settings.usd,
    each.order,
  ];
  return priced
    .map((each) => ({ each, key: score(each) }))
    .sort((a, b) => lexical(a.key, b.key))
    .map(({ each }) => ({ provider: each.provider, settings: each.settings }));
}

/** How many routed models a call tries when the ones before refused before any work. */
export const ROUTE_TRIES = 3;

export function createMediaRouter(deps: { providers: VideoProviders; fetch?: typeof fetch }) {
  const fetchImpl = deps.fetch ?? fetch;
  const openrouter = createOpenRouterModelCatalog({ fetch: deps.fetch, output: "image", curated: IMAGE_MODEL_CHOICES.openrouter });
  let modelgo: { key: string; at: number; ids: string[] | null } | null = null;
  const listing = {
    openrouterImages: () => openrouter.load(),
    // shortcut: one key's list kept ten minutes, a failed read a minute; read it every call if keys start changing often.
    modelgoImages: async (key: string) => {
      if (!modelgo || modelgo.key !== key || Date.now() - modelgo.at > (modelgo.ids ? 10 : 1) * 60_000) modelgo = { key, at: Date.now(), ids: await modelgoImageModels(fetchImpl, key) };
      return modelgo.ids;
    },
  };
  return {
    images: async (cfg: ImageCredentials, ask: ImageRouteAsk): Promise<ImageSlot[]> => rankImages(await imageModels(cfg, listing), ask),
    videos: async (cfg: VideoCredentials, ask: VideoRouteAsk): Promise<RoutedClip[]> => rankVideos(await videoModels(cfg, deps.providers), ask),
  };
}

export type MediaRouter = ReturnType<typeof createMediaRouter>;
