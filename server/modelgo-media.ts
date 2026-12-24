import { z } from "zod";

import { plainRefusal } from "./drivers/modelgo.ts";
import type { VideoModel } from "./video-generation.ts";

export const MODELGO_API = "https://api.modelgo.ai/v1";
/** Security: a ModelGo key goes to this host only. */
export const MODELGO_HOST = new URL(MODELGO_API).host;
/** The catalog https://modelgo.ai/models reads, read 2026-12-02. It is not in ModelGo's API docs and is the only place a price, and
 * the APIs a model is offered on, are listed, so it is read without the key, checked field by field, and a model it does not
 * price is never used. */
export const MODELGO_CATALOG_URL = "https://modelgo-web-api.modelgo.ai/api/v1/catalog/models";
const CATALOG_PAGES_MAX = 10;
const CATALOG_TTL_MS = 60 * 60_000;
const CATALOG_FAILED_TTL_MS = 60_000;
const TIMEOUT_MS = 10_000;

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const listedRow = z.object({ id: z.string().trim().min(1).max(200), output_modalities: z.array(z.string()).optional() });

/** The models this key may call that make `output`, in ModelGo's order (`GET /v1/models`); null when ModelGo could not be asked. */
export async function modelgoModels(fetchImpl: typeof fetch, key: string, output: "image" | "video"): Promise<string[] | null> {
  if (!key) return null;
  try {
    const response = await fetchImpl(`${MODELGO_API}/models`, { headers: bearer(key), redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const list = z.object({ data: z.array(z.unknown()) }).safeParse(await response.json());
    if (!list.success) return null;
    return [...new Set(list.data.data.flatMap((raw) => {
      const row = listedRow.safeParse(raw);
      return row.success && row.data.output_modalities?.includes(output) ? [row.data.id] : [];
    }))];
  } catch {
    return null;
  }
}

/** One output price the catalog lists for a video model, with the size, sound and input its label names. */
export interface ModelgoTier {
  /** "720p", "2k": the label's size, lower-cased. */
  resolution?: string;
  audio?: boolean;
  mode?: "text" | "image" | "video";
  /** Dollars a second; null when the tier is priced another way (tokens) or its label names something not read here. */
  usdPerSecond: number | null;
}

export interface ModelgoListing {
  name: string;
  tiers: ModelgoTier[];
  /** The APIs ModelGo offers the model on, by the codes of its catalog (`content_generation`, `openai_images`, …). */
  protocols: string[];
}

/** The API a clip is made on: ModelGo's unified video API when the model is offered on it, else its content generation task API,
 * which the unified one fronts; null when it is on neither (Wan 3.0 is on DashScope's own API only). */
export function modelgoVideoApi(listing: ModelgoListing | undefined): "modelgo_videos" | "content_generation" | null {
  return (["modelgo_videos", "content_generation"] as const).find((api) => listing?.protocols.includes(api)) ?? null;
}

/** The API an image is made on: ModelGo's unified image API, else its OpenAI Images API, else Gemini's generateContent (the Gemini
 * image models); null when it is on none of them. */
export function modelgoImageApi(listing: ModelgoListing): "modelgo_images" | "openai_images" | "gemini_generate_content_managed" | null {
  return (["modelgo_images", "openai_images", "gemini_generate_content_managed"] as const).find((api) => listing.protocols.includes(api)) ?? null;
}

const tierSchema = z.object({ label_en: z.string().max(200), price: z.string().max(40), unit_en: z.string().max(40), bucket: z.string().max(80).nullish() });
const itemSchema = z.object({
  model_id: z.string().min(1).max(200), name: z.string().max(200).nullish(), price_tiers: z.array(z.unknown()).nullish(),
  protocols: z.array(z.string().max(80)).max(60).nullish(),
});
const pageSchema = z.object({
  code: z.literal(0),
  data: z.object({ items: z.array(z.unknown()), has_more: z.boolean().nullish(), next_cursor: z.string().max(500).nullish() }),
});
const MODES = new Map<string, ModelgoTier["mode"]>([["text to video", "text"], ["image to video", "image"], ["video to video", "video"]]);

/** A catalog tier as labelled on 2026-12-02: "720P · With audio", "Text to video · 768P", "2K". A charge per input image is not a rate. */
export function parseModelgoTier(raw: unknown): ModelgoTier | null {
  const tier = tierSchema.safeParse(raw);
  if (!tier.success || tier.data.bucket === "image_input") return null;
  const price = Number(tier.data.price);
  if (!tier.data.price.trim() || !Number.isFinite(price) || price < 0) return null;
  const parsed: ModelgoTier = { usdPerSecond: tier.data.unit_en === "s" ? price : null };
  for (const part of tier.data.label_en.split("·").map((each) => each.trim().toLowerCase())) {
    if (/^(?:\d{3,4}p|\dk)$/.test(part)) parsed.resolution = part;
    else if (part === "with audio" || part === "no audio") parsed.audio = part === "with audio";
    else if (MODES.has(part)) parsed.mode = MODES.get(part);
    else parsed.usdPerSecond = null;
  }
  return parsed;
}

/** Dollars a second for a clip: the dearest tier that fits its size, its sound (any, when it is left to the model) and its input
 * (a frame image makes it image to video), so a loose fit is never priced low. null when none fits, or one that fits is not
 * priced by the second. */
export function modelgoRate(tiers: readonly ModelgoTier[], clip: { resolution: string; audio: boolean | null; imageToVideo: boolean }): number | null {
  const mode = clip.imageToVideo ? "image" : "text";
  const fits = tiers.filter((tier) => (tier.resolution === undefined || tier.resolution === clip.resolution.toLowerCase())
    && (tier.audio === undefined || clip.audio === null || tier.audio === clip.audio)
    && (tier.mode === undefined || tier.mode === mode));
  const rates = fits.map((tier) => tier.usdPerSecond);
  return rates.length && rates.every((rate) => rate !== null) ? Math.max(...rates as number[]) : null;
}

/** Clip lengths the catalog's description gives for the default model, read 2026-12-02. Other models' lengths are not listed: the
 * asked length is sent, and the clip's sentence says the length ModelGo reports when it differs. */
const DURATIONS = new Map([["veo-3.1-lite", [4, 6, 8]]]);
const ANY_LENGTH = Array.from({ length: 30 }, (_, index) => index + 1);

/** A model the key lists, priced from its catalog listing; with no listing, nothing prices it. ModelGo lists no shapes or frames for
 * a model, so every one is offered: the unified API refuses one the model does not take, the task API may ignore it. */
export function modelgoVideoModel(id: string, listing: ModelgoListing | undefined): VideoModel {
  const tiers = listing?.tiers ?? [];
  return {
    id, name: listing?.name ?? id,
    durations: DURATIONS.get(id) ?? ANY_LENGTH,
    resolutions: [...new Set(tiers.flatMap((tier) => tier.resolution ? [tier.resolution] : []))],
    aspects: ["16:9", "9:16", "1:1"], frames: ["first_frame", "last_frame"], audioDefault: null, skus: {},
    rate: (clip, imageToVideo) => modelgoRate(tiers, { ...clip, imageToVideo }),
  };
}

async function readCatalog(fetchImpl: typeof fetch): Promise<Map<string, ModelgoListing> | null> {
  const listings = new Map<string, ModelgoListing>();
  let cursor: string | undefined;
  try {
    for (let page = 0; page < CATALOG_PAGES_MAX; page += 1) {
      const url = new URL(MODELGO_CATALOG_URL);
      url.searchParams.set("page_size", "50");
      if (cursor) url.searchParams.set("cursor", cursor);
      const response = await fetchImpl(url.href, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }
      const parsed = pageSchema.safeParse(await response.json());
      if (!parsed.success) return null;
      for (const raw of parsed.data.data.items) {
        const item = itemSchema.safeParse(raw);
        if (!item.success) continue;
        listings.set(item.data.model_id, {
          name: item.data.name?.trim() || item.data.model_id,
          tiers: (item.data.price_tiers ?? []).flatMap((tier) => parseModelgoTier(tier) ?? []),
          protocols: item.data.protocols ?? [],
        });
      }
      cursor = (parsed.data.data.has_more && parsed.data.data.next_cursor) || undefined;
      if (!cursor) break;
    }
    return listings;
  } catch {
    return null;
  }
}

const catalogs = new WeakMap<typeof fetch, { at: number; listings: Map<string, ModelgoListing> | null }>();

/** The catalog's listings by model id, never asked for with the key, and kept an hour (a minute after a failure) for each fetch. */
export async function modelgoCatalog(fetchImpl: typeof fetch): Promise<Map<string, ModelgoListing> | null> {
  const cached = catalogs.get(fetchImpl);
  if (cached && Date.now() - cached.at < (cached.listings ? CATALOG_TTL_MS : CATALOG_FAILED_TTL_MS)) return cached.listings;
  const read = { at: Date.now(), listings: await readCatalog(fetchImpl) };
  catalogs.set(fetchImpl, read);
  return read.listings;
}

const problemSchema = z.object({
  param: z.string().max(120),
  code: z.string().max(80),
  reason: z.string().max(300).optional(),
  allowed: z.array(z.union([z.string().max(80), z.number()])).max(40).optional(),
});
const errorBodySchema = z.object({
  error: z.object({
    details: z.array(z.unknown()).nullish(),
    metadata: z.object({ admission_problems: z.array(z.unknown()).nullish() }).nullish(),
  }),
});

/** What to say about a model ModelGo does not offer on an API images or clips are made with here. */
export function modelgoNotOffered(model: string, kind: "image" | "video"): string {
  return kind === "image"
    ? `ModelGo does not offer ${model} on an API images can be made with here (it needs ModelGo's OpenAI Images or Gemini API). Pick another ModelGo model in Settings → AI → Images.`
    : `ModelGo does not offer ${model} on an API clips can be made with here (it needs ModelGo's task API). Pick another ModelGo model in Settings → AI → Video generation.`;
}

/** Why ModelGo turned a request down, from the refusals it documents (https://modelgo.ai/docs/models/video/unified and
 * /docs/models/images/unified, read 2026-12-02); undefined when its answer names none. Only those fields are read, never the
 * rest of the body. */
export function modelgoRefusal(status: number, body: string, model: string, kind: "image" | "video"): string | undefined {
  const billing = plainRefusal(status, body);
  if (billing) return billing;
  if (status === 400 && body.includes("model_protocol_not_offered")) return modelgoNotOffered(model, kind);
  let answer: unknown;
  try { answer = JSON.parse(body); } catch { return undefined; }
  const error = errorBodySchema.safeParse(answer).data?.error;
  const problems = (error?.details ?? error?.metadata?.admission_problems ?? []).flatMap((raw) => problemSchema.safeParse(raw).data ?? []);
  if (!problems.length) return undefined;
  const oneLine = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 200);
  const said = problems.slice(0, 6).map(({ param, code, reason, allowed }) => allowed?.length
    ? `${oneLine(param)} must be one of ${allowed.map((value) => oneLine(String(value))).join(", ")}`
    : `${oneLine(param)}: ${oneLine(reason ?? code)}`);
  return `ModelGo did not take this request for ${model}: ${said.join("; ")}.`;
}

export type ModelgoOffer = "offered" | "protocol_missing" | "unreachable" | "unexpected";

/** Whether ModelGo offers `model` on one of `protocols`, from `GET /v1/models/{model}/endpoints`. Its answer is not documented, so it
 * is searched for the protocols' names. Nothing is made. */
export async function modelgoOffers(fetchImpl: typeof fetch, key: string, model: string, protocols: readonly string[]): Promise<ModelgoOffer> {
  const url = model.includes("/") ? `${MODELGO_API}/models/endpoints?model=${encodeURIComponent(model)}` : `${MODELGO_API}/models/${encodeURIComponent(model)}/endpoints`;
  try {
    const response = await fetchImpl(url, { headers: bearer(key), redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return response.status >= 500 || response.status === 429 ? "unreachable" : "unexpected";
    }
    const answer: unknown = await response.json().catch(() => undefined);
    if (answer === undefined) return "unexpected";
    const text = JSON.stringify(answer);
    return protocols.some((protocol) => text.includes(`"${protocol}"`)) ? "offered" : "protocol_missing";
  } catch {
    return "unreachable";
  }
}
