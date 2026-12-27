import type { ReadableStreamReadResult } from "node:stream/web";
import { z } from "zod";

import { IMAGE_DEFAULT_MODELS, IMAGE_PROVIDERS, RETIRED_OPENAI_IMAGE_MODELS, looksLikeApiKey, supportsImageComplexity, normalizeImageGenerationUrl, type ImageGenerationConfig, type ImageProvider } from "../shared/image-generation.ts";
import { decodeGeneratedImage } from "./generated-image.ts";
import { generateHiggsfieldImage, higgsfieldReady } from "./higgsfield-mcp.ts";
import { mediaKey, type ConnectionCredentials, type KeySource } from "./media-connections.ts";
import { MODELGO_API, MODELGO_HOST, modelgoCatalog, modelgoImageApi, modelgoNotOffered, modelgoRefusal } from "./modelgo-media.ts";
import { BASE_ASPECTS, capabilitiesProblem, openrouterImageCapabilities } from "./image-model-capabilities.ts";

export const IMAGE_GENERATION_TIMEOUT_MS = 120_000;
const MAX_UPSTREAM_RESPONSE_BYTES = 15 * 1024 * 1024;

const imagesApiResponseSchema = z.object({
  // OpenAI-compatible gateways (DeepInfra and others) send unused fields such as url as null.
  data: z.array(z.object({ b64_json: z.string().min(1).nullish() })).min(1),
});

const geminiResponseSchema = z.object({
  candidates: z.array(z.object({ content: z.object({ parts: z.array(z.object({ thought: z.boolean().optional(), inlineData: z.object({ data: z.string() }).optional() })) }).optional() })),
});

export interface ImageCredentials extends ConnectionCredentials {
  imageGen?: ImageGenerationConfig;
}

export interface ImageSlot {
  provider: ImageProvider;
  model: string;
}

export type ImageAspect = "1:1" | "16:9" | "9:16";

export interface ImageInput {
  bytes: Buffer;
  mime: string;
}

export interface ImageRequest {
  prompt: string;
  /** A shape such as 1:1, 16:9, 3:4 or 21:9; what the provider takes is checked against the model. */
  aspect?: string;
  /** A size tier such as 1K or 4K, for a model with tiers. */
  resolution?: string;
  /** The file type made, for a model that takes a choice. */
  outputFormat?: "png" | "jpeg" | "webp";
  draft?: boolean;
  /** An animated GIF, from a GPT-Image-2.6 model only. */
  gif?: { frames?: number; frameDurationMs?: number };
  /** Changes `image` instead of making a new one; `markup` is a transparent PNG of marks drawn over it (GPT-Image-2.6 only). */
  edit?: { image: ImageInput; markup?: ImageInput };
  /** Images the new one is made from, such as a logo, a product shot or a character, in the order given. */
  references?: readonly ImageInput[];
  /** Optional provider-specific parameters passed through without rewriting the wire contract. */
  params?: Record<string, string | number | boolean | null>;
}

function extraParams(params: ImageRequest["params"]) {
  const seed = params?.seed;
  const quality = params?.quality;
  if (seed !== undefined && (typeof seed !== "number" || !Number.isSafeInteger(seed))) fail("Invalid image seed", 400, true);
  if (quality !== undefined && quality !== "auto" && quality !== "low" && quality !== "medium" && quality !== "high") fail("Invalid image quality", 400, true);
  return { ...(seed !== undefined && { seed }), ...(quality !== undefined && { quality }) };
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export function pngInfo(bytes: Buffer): { width: number; height: number; alpha: boolean } | null {
  if (bytes.length < 26 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  return {
    width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20),
    alpha: bytes[25] === 4 || bytes[25] === 6 || bytes.includes("tRNS", 0, "latin1"),
  };
}

/** Why the markup cannot go with this image, in words a bot can act on; null when it can. */
export function markupProblem(image: ImageInput, markup: ImageInput): string | null {
  const marks = pngInfo(markup.bytes);
  if (!marks) return "The markup must be a PNG.";
  if (!marks.alpha) return "The markup must be a transparent PNG: the marks drawn on a transparent background, not a flattened copy of the image.";
  const base = pngInfo(image.bytes);
  if (base && (base.width !== marks.width || base.height !== marks.height)) {
    return `The markup is ${marks.width}x${marks.height} but the image is ${base.width}x${base.height}; they must be the same size.`;
  }
  return null;
}

export interface GeneratedImage {
  bytes: Buffer;
  mime: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
}

export interface GeneratedSlotImage extends GeneratedImage, ImageSlot {
  usedFallback: boolean;
  /** Why the base did not make it, when the backup did. */
  baseError?: string;
}

const OPENAI_SIZES: Record<ImageAspect, string> = { "1:1": "1024x1024", "16:9": "1536x1024", "9:16": "1024x1536" };
/** The size a fixed-size provider gets for a shape: only the three it maps reach it (checked first). */
const openaiSize = (aspect?: string) => OPENAI_SIZES[(aspect ?? "1:1") as ImageAspect] ?? OPENAI_SIZES["1:1"];
const askedQuality = (request: ImageRequest) => request.params?.quality;

/** GPT Image 2 and later take any WIDTHxHEIGHT inside these bounds
 * (https://developers.openai.com/api/docs/guides/image-generation, read 2026-12-25). */
const OPENAI_MAX_EDGE = 3840;
const OPENAI_MAX_PIXELS = 8_294_400;
const OPENAI_ASPECTS: readonly string[] = ["1:1", "16:9", "9:16", "3:2", "2:3", "4:3", "3:4", "4:5", "5:4", "21:9", "9:21", "2:1", "1:2", "3:1", "1:3"];
const OPENAI_TIER_EDGES: Record<string, number> = { "1K": 1024, "2K": 2048, "4K": 2880 };
const flexibleOpenaiModel = (model: string) => /^gpt-image-(?:[2-9])(?:[.-]|$)/.test(model);

function openaiFlexibleSize(aspect = "1:1", resolution?: string): string {
  const [w = 1, h = 1] = aspect.split(":").map(Number);
  const ratio = w / h;
  const edge = resolution ? OPENAI_TIER_EDGES[resolution] ?? 1024 : undefined;
  const long = Math.max(ratio, 1 / ratio);
  const width = edge ? edge * Math.sqrt(ratio) : ratio === 1 ? 1024 : ratio > 1 ? 1536 : 1536 * ratio;
  const height = edge ? edge / Math.sqrt(ratio) : width / ratio;
  const scale = Math.min(1, OPENAI_MAX_EDGE / (Math.min(width, height) * long), Math.sqrt(OPENAI_MAX_PIXELS / (width * height)));
  const edges = [width, height].map((value) => Math.floor((value * scale) / 16 + 1e-6) * 16);
  // Both edges round down to a multiple of 16, which can take a 3:1 shape past the 3:1 limit.
  return edges.map((value) => Math.min(value, Math.min(...edges) * 3)).join("x");
}

const OPENAI_EDITS_URL = "https://api.openai.com/v1/images/edits";
const MODELGO_IMAGES_URL = `${MODELGO_API}/modelgo/images`;
/** ModelGo takes a request body up to 10 MiB, reference images included, on its unified and its OpenAI Images API
 * (docs/models/images/unified and /images/generations, read 2026-12-02). */
const MODELGO_BODY_MAX_BYTES = 10 * 2 ** 20;

/** How a provider's request carries reference images. */
interface ReferenceWire {
  url: (slot: ImageSlot) => string;
  /** The request body, from the fields a plain generation sends and the references. */
  body: (plain: Record<string, unknown>, references: readonly ImageInput[], request: ImageRequest) => FormData | Record<string, unknown>;
  /** Headers carrying the key, when it is not a bearer token. */
  auth?: (key: string) => Record<string, string>;
  /** The answer's base64 image when it is not an Images API answer: undefined when there is none. */
  image?: (answer: unknown) => string | undefined;
}

/** An edit with no shape asked keeps the source's: every provider here then follows the input image. */
const shapeFor = (request: ImageRequest) => request.aspect ?? (request.edit ? undefined : "1:1");

const dataUrl = (image: ImageInput) => `data:${image.mime};base64,${image.bytes.toString("base64")}`;
const inputReferences = (references: readonly ImageInput[]) => references.map((image) => ({ type: "image_url", image_url: { url: dataUrl(image) } }));

function multipart(fields: Record<string, unknown>, files: ReadonlyArray<readonly [field: string, image: ImageInput, name: string]>): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, String(value));
  for (const [field, image, name] of files) form.append(field, new Blob([new Uint8Array(image.bytes)], { type: image.mime }), name);
  return form;
}

/** The OpenAI Images API's edits, on OpenAI or on ModelGo, which takes the same requests. GPT image models take up to 16 images as
 * repeated image[] parts. */
const imageEdits = (url: string): ReferenceWire => ({ url: () => url, body: (plain, references) => multipart(plain, references.map((image, index) => ["image[]", image, `reference-${index + 1}`] as const)) });

/** Gemini's native generateContent, on Google or on ModelGo, which takes the same request: the prompt and each reference as inline
 * parts. Without `auth`, the key goes as a bearer token. */
const geminiGenerateContent = (base: string, auth?: (key: string) => Record<string, string>): ReferenceWire => ({
  url: (slot) => `${base}/models/${encodeURIComponent(slot.model)}:generateContent`,
  body: (_plain, references, request) => {
    const { seed } = extraParams(request.params);
    const aspect = shapeFor(request);
    const imageConfig = { ...(aspect && { aspectRatio: aspect }), ...(request.resolution && { imageSize: request.resolution }) };
    return {
      contents: [{ parts: [{ text: request.prompt }, ...references.map((image) => ({ inlineData: { mimeType: image.mime, data: image.bytes.toString("base64") } }))] }],
      generationConfig: { responseModalities: ["TEXT", "IMAGE"], ...(seed !== undefined && { seed }), ...(Object.keys(imageConfig).length && { imageConfig }) },
    };
  },
  ...(auth ? { auth } : {}),
  // A thinking model may also return draft images as thought parts; the final image is the last other one.
  image: (answer) => geminiResponseSchema.safeParse(answer).data?.candidates[0]?.content?.parts.findLast((part) => part.inlineData && !part.thought)?.inlineData?.data,
});

function refuseOverModelgoLimit(bytes: number): void {
  if (bytes > MODELGO_BODY_MAX_BYTES) {
    fail(`ModelGo takes reference images up to 10 MiB in all, sent inside the request; these come to ${(bytes / 2 ** 20).toFixed(1)} MiB. Use fewer or smaller images.`, 400, true);
  }
}

/** `wire`, refusing a JSON body over ModelGo's 10 MiB before it is sent. */
const underModelgoLimit = (wire: ReferenceWire): ReferenceWire => ({
  ...wire,
  body: (plain, references, request) => {
    const body = wire.body(plain, references, request);
    refuseOverModelgoLimit(Buffer.byteLength(JSON.stringify(body)));
    return body;
  },
});

type ImageProviderEntry = KeySource<ImageCredentials> & {
  name: string;
  missing: string;
  url: (cfg: ImageCredentials) => string;
  editUrl?: string;
  body: (request: ImageRequest) => Record<string, unknown>;
  /** What this provider (or model) can be asked for; a list left out takes anything, an empty one nothing. */
  options: ImageOptions;
  /** A model that changes what is on offer, over `options`. */
  optionsFor?: (model: string) => ImageOptions;
  /** Absent when the provider cannot make an image from reference images. */
  references?: ReferenceWire;
  /** The wire every request goes on, with reference images or without, when the provider has no Images API shape. */
  native?: ReferenceWire;
  /** The sentence a refusal the provider documents reads as; undefined for any other answer, whose body is never shown. */
  refusal?: (status: number, body: string, model: string) => string | undefined;
};

/** What a provider can be asked for. A shape, size tier or file type outside these lists is refused before any request. */
interface ImageOptions {
  aspect: readonly string[] | undefined;
  resolution: readonly string[] | undefined;
  outputFormat: readonly string[];
  /** The image qualities it takes; left out when it takes no quality at all. */
  quality?: readonly string[];
  /** The most reference images it takes; null: not known here, so the model's own refusal decides. */
  maxReferences: number | null;
}

/** The shapes every fixed-size provider maps to a pixel size. */
const noExtras = { resolution: [], outputFormat: [] } as const;
/** xAI's documented ratios (docs.x.ai image generation): the Imagine models take these and 1k or 2k. */
const XAI_OPTIONS: ImageOptions = { aspect: ["1:1", "3:4", "4:3", "9:16", "16:9", "2:3", "3:2", "9:19.5", "19.5:9", "9:20", "20:9", "1:2", "2:1", "21:9", "5:2"], resolution: ["1K", "2K"], outputFormat: [], quality: ["auto", "low", "medium"], maxReferences: 5 };
/** Gemini's imageConfig presets (ai.google.dev image generation, read 2026-12-25): the newer Flash models add the
 * 1:4, 4:1, 1:8 and 8:1 ratios. */
const GEMINI_BASE_ASPECTS: readonly string[] = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"];
const GEMINI_WIDE_ASPECTS: readonly string[] = [...GEMINI_BASE_ASPECTS, "1:4", "4:1", "1:8", "8:1"];
/** imageSize is a model's own. A model not named here is asked whatever the call says, and Google decides. */
const GEMINI_MODELS: ReadonlyArray<readonly [prefix: string, aspect: readonly string[], resolution: readonly string[]]> = [
  ["gemini-2.5-flash-image", GEMINI_BASE_ASPECTS, []],
  ["gemini-3.1-flash-lite-image", GEMINI_WIDE_ASPECTS, ["1K"]],
  ["gemini-3.1-flash-image", GEMINI_WIDE_ASPECTS, ["512", "1K", "2K", "4K"]],
  ["gemini-3-pro-image", GEMINI_BASE_ASPECTS, ["1K", "2K", "4K"]],
  ["gemini-nano-banana-2.1", GEMINI_WIDE_ASPECTS, ["1K", "2K", "4K"]],
  ["gemini-nano-banana-3", GEMINI_WIDE_ASPECTS, ["1K", "2K", "4K", "8K"]],
];
function geminiOptions(model: string): Pick<ImageOptions, "aspect" | "resolution"> {
  const known = GEMINI_MODELS.find(([prefix]) => model === prefix || model === `${prefix}-preview`);
  return { aspect: known?.[1], resolution: known?.[2] };
}

const PROVIDERS: Record<ImageProvider, ImageProviderEntry> = {
  openai: {
    name: "OpenAI",
    missing: "Add an OpenAI API key first",
    ownKey: (cfg) => cfg.imageGen?.key,
    connection: "openai",
    url: () => "https://api.openai.com/v1/images/generations",
    editUrl: OPENAI_EDITS_URL,
    body: (request) => ({ size: openaiSize(request.aspect), quality: request.draft ? "low" : "auto", output_format: request.outputFormat ?? "webp" }),
    options: { aspect: BASE_ASPECTS, ...noExtras, outputFormat: ["png", "jpeg", "webp"], quality: ["auto", "low", "medium", "high"], maxReferences: 16 },
    optionsFor: (model) => ({
      ...PROVIDERS.openai.options,
      ...(flexibleOpenaiModel(model) && { aspect: OPENAI_ASPECTS, resolution: Object.keys(OPENAI_TIER_EDGES) }),
    }),
    references: imageEdits(OPENAI_EDITS_URL),
  },
  xai: {
    name: "xAI",
    missing: "Add an xAI API key first",
    connection: "xai",
    url: () => "https://api.x.ai/v1/images/generations",
    body: (request) => {
      const aspect = shapeFor(request);
      return { response_format: "b64_json", ...(aspect && { aspect_ratio: aspect }), ...(request.resolution && { resolution: request.resolution.toLowerCase() }) };
    },
    options: XAI_OPTIONS,
    // Multi-image editing takes up to five source images.
    references: {
      url: () => "https://api.x.ai/v1/images/edits",
      body: (plain, references) => {
        const images = references.map((image) => ({ type: "image_url", url: dataUrl(image) }));
        return { ...plain, ...(images.length === 1 ? { image: images[0] } : { images }) };
      },
    },
  },
  gemini: {
    name: "Gemini",
    missing: "Add a Gemini API key first",
    ownKey: (cfg) => cfg.imageGen?.geminiKey,
    connection: "gemini",
    // Google's OpenAI-compatible route; the native API has no stable Images shape.
    url: () => "https://generativelanguage.googleapis.com/v1beta/openai/images/generations",
    body: (request) => ({ response_format: "b64_json", size: openaiSize(request.aspect), n: 1 }),
    options: { aspect: BASE_ASPECTS, ...noExtras, maxReferences: 14 },
    // The OpenAI-compatible route takes no input images, so references go to the native generateContent.
    references: geminiGenerateContent("https://generativelanguage.googleapis.com/v1beta", (key) => ({ "x-goog-api-key": key })),
  },
  openrouter: {
    name: "OpenRouter",
    missing: "Add an OpenRouter API key first",
    connection: "openrouter",
    url: () => "https://openrouter.ai/api/v1/images",
    body: (request) => ({
      ...(shapeFor(request) && { aspect_ratio: shapeFor(request) }),
      ...(request.resolution && { resolution: request.resolution }),
      ...(request.outputFormat && { output_format: request.outputFormat }),
    }),
    options: { aspect: BASE_ASPECTS, ...noExtras, maxReferences: null },
    references: {
      url: () => "https://openrouter.ai/api/v1/images",
      body: (plain, references) => ({ ...plain, input_references: inputReferences(references) }),
    },
  },
  modelgo: {
    name: "ModelGo",
    missing: "Add a ModelGo API key first",
    connection: "modelgo",
    url: () => MODELGO_IMAGES_URL,
    body: (request) => ({ response_format: "b64_json", size: openaiSize(request.aspect), n: 1 }),
    options: { aspect: BASE_ASPECTS, ...noExtras, maxReferences: null },
    references: underModelgoLimit({ url: () => MODELGO_IMAGES_URL, body: (plain, references) => ({ ...plain, input_references: inputReferences(references) }) }),
    refusal: (status, body, model) => modelgoRefusal(status, body, model, "image"),
  },
  higgsfield: {
    name: "Higgsfield",
    missing: "Connect Higgsfield in Plugins first",
    url: () => "",
    body: () => ({}),
    options: { aspect: BASE_ASPECTS, ...noExtras, maxReferences: null },
  },
  custom: {
    name: "Custom",
    missing: "Set a valid custom image API URL and model first",
    ownKey: (cfg) => cfg.imageGen?.customApiKey,
    url: (cfg) => `${customImageUrl(cfg)}/images/generations`,
    body: (request) => ({ response_format: "b64_json", size: openaiSize(request.aspect), n: 1 }),
    options: { aspect: BASE_ASPECTS, ...noExtras, maxReferences: null },
  },
};

/** Gemini's image models on Google's own API (https://ai.google.dev/gemini-api/docs/image-generation, read 2026-12-02): the
 * native generateContent, references or not. The OpenAI-compatible images route is not documented to serve them; it stays for
 * any other model typed for Gemini (Imagen). */
const GEMINI_IMAGE_MODELS: ImageProviderEntry = {
  ...PROVIDERS.gemini,
  native: PROVIDERS.gemini.references,
  optionsFor: (model) => ({ ...PROVIDERS.gemini.options, ...geminiOptions(model), outputFormat: [] }),
};
const geminiImageModel = (model: string) => model.startsWith("gemini-");

const modelgoEdits = imageEdits(`${MODELGO_API}/images/edits`);
/** A model ModelGo offers on its OpenAI Images API rather than its unified one (https://modelgo.ai/docs/models/images/generations,
 * read 2026-12-02): OpenAI's requests on ModelGo's address, without WebP, which it refuses, and without input_fidelity. */
const MODELGO_OPENAI_IMAGES: ImageProviderEntry = {
  ...PROVIDERS.modelgo,
  url: () => `${MODELGO_API}/images/generations`,
  body: (request) => ({ response_format: "b64_json", size: openaiSize(request.aspect), quality: request.draft ? "low" : "auto", n: 1 }),
  references: {
    url: modelgoEdits.url,
    body: (plain, references, request) => {
      // The multipart framing adds well under a kibibyte a part.
      refuseOverModelgoLimit(references.reduce((bytes, image) => bytes + image.bytes.length + 1024, Buffer.byteLength(JSON.stringify(plain)) + 1024));
      return modelgoEdits.body(plain, references, request);
    },
  },
};

/** A Gemini image model on ModelGo (https://modelgo.ai/docs/models/images/gemini-image, read 2026-12-02): Gemini's generateContent
 * on ModelGo's address, the key as a bearer token, one image a request at the model's default 1K size. */
const MODELGO_GEMINI_IMAGES: ImageProviderEntry = { ...PROVIDERS.modelgo, native: underModelgoLimit(geminiGenerateContent(`https://${MODELGO_HOST}/v1beta`)) };

/** ModelGo's request for `model`, on the API its catalog listing offers it on. A model the catalog does not list, or every model
 * while the catalog cannot be read, goes to the OpenAI Images API, which refuses a model it does not take before charging. */
async function modelgoImages(model: string, references: boolean, fetchImpl: typeof fetch): Promise<ImageProviderEntry> {
  const listing = (await modelgoCatalog(fetchImpl))?.get(model);
  const api = listing ? modelgoImageApi(listing) : "openai_images";
  if (api === "modelgo_images") return PROVIDERS.modelgo;
  if (api === "gemini_generate_content_managed") return MODELGO_GEMINI_IMAGES;
  if (!api) fail(modelgoNotOffered(model, "image"), 409, true);
  if (references && listing && !listing.protocols.includes("openai_images_edits")) {
    fail(`ModelGo does not offer ${model} on its image edits API, so it cannot make an image from reference images. Leave the references out, or pick another model.`, 409, true);
  }
  return MODELGO_OPENAI_IMAGES;
}

export function imageProviderName(provider: ImageProvider): string {
  return PROVIDERS[provider].name;
}

const REFERENCE_PROVIDERS = new Intl.ListFormat("en").format(IMAGE_PROVIDERS.filter((provider) => PROVIDERS[provider].references).map(imageProviderName));

export function imageProviderKey(cfg: ImageCredentials, provider: ImageProvider): string {
  return mediaKey(cfg, PROVIDERS[provider]);
}

/** The base when the person never chose one: the first of these with a key. */
const IMAGE_AUTO_ORDER: readonly ImageProvider[] = ["openai", "gemini", "openrouter", "xai", "modelgo"];

const UNREACHED_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]);
/** Answers that refuse before any work: no access, no credit, or rate limited. */
const NOT_STARTED_STATUSES = new Set([401, 402, 403, 429]);

const MODEL_MISSING = /model_not_found|not[ _]found|is not supported|unsupported model|model_protocol_not_offered/i;
/** Words of a refusal about the prompt itself: a provider's safety decision is never routed around by asking another. */
const PROMPT_REFUSED = /safety|polic(?:y|ies)|moderation|content[ _-]?filter|blocked|violat|prohibited|inappropriate|harmful/i;

/** An answer that refused this key or model before any work, so another key or model may take the request: no key or credit,
 * a rate limit, a model it does not have or offer (`documented`: a refusal the provider documents), never one about the prompt.
 * The body is only read for this; it is never shown. */
export function refusedForModel(status: number, body: string, documented = false): boolean {
  if (PROMPT_REFUSED.test(body)) return false;
  return documented || NOT_STARTED_STATUSES.has(status) || status === 404 || ((status === 400 || status === 422) && MODEL_MISSING.test(body));
}

function fail(message: string, status: number, neverStarted = false): never {
  throw Object.assign(new Error(message), { status, neverStarted });
}

export function shouldUseFallback(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { neverStarted?: unknown }).neverStarted === true);
}

export function customImageUrl(cfg: ImageCredentials): string {
  try {
    if (cfg.imageGen?.customUrl?.trim()) return normalizeImageGenerationUrl(cfg.imageGen.customUrl);
  } catch {
    // A manually edited invalid URL must not become an outbound request.
  }
  return "";
}

export function imageSlots(cfg: ImageCredentials): { primary: ImageSlot; fallback: ImageSlot | null } {
  // A key saved as a model, or an OpenAI model OpenAI has shut down, is never sent: the slot acts as if no model was typed.
  const keys = new Set(IMAGE_PROVIDERS.map((provider) => imageProviderKey(cfg, provider)).filter(Boolean));
  const retired = (provider: ImageProvider, id: string) => provider === "openai" && (RETIRED_OPENAI_IMAGE_MODELS as readonly string[]).includes(id);
  const usable = (provider: ImageProvider, model?: string) => {
    const id = model?.trim() ?? "";
    return id && !keys.has(id) && !looksLikeApiKey(id) && !retired(provider, id) ? id : "";
  };
  // Custom has no default model, so a Custom slot saved without one uses the last model typed for Custom.
  const resolveSlot = (provider: ImageProvider, model?: string): ImageSlot => ({
    provider,
    model: usable(provider, model) || (provider === "custom" ? usable(provider, cfg.imageGen?.customModel) : "") || IMAGE_DEFAULT_MODELS[provider],
  });
  const saved = cfg.imageGen?.primary;
  const primary = saved ? resolveSlot(saved.provider, saved.model) : resolveSlot(cfg.imageGen?.provider ?? IMAGE_AUTO_ORDER.find((provider) => imageProviderKey(cfg, provider)) ?? "openai");
  const backup = cfg.imageGen?.fallback;
  const fallback = backup ? resolveSlot(backup.provider, backup.model) : null;
  const same = fallback && fallback.provider === primary.provider && fallback.model === primary.model;
  return { primary, fallback: same ? null : fallback };
}

/** The person chose an image provider in Settings: their base (and backup) make every image. Otherwise Settings show
 * Automatic and the media router picks each image's model. */
export const imageChosenInSettings = (cfg: ImageCredentials): boolean => Boolean(cfg.imageGen?.primary || cfg.imageGen?.provider);

export function imageSlotConfigured(cfg: ImageCredentials, slot: ImageSlot): boolean {
  if (slot.provider === "custom") return Boolean(customImageUrl(cfg) && slot.model);
  if (slot.provider === "higgsfield") return higgsfieldReady() && Boolean(slot.model);
  return Boolean(imageProviderKey(cfg, slot.provider) && slot.model);
}

export function imageGenerationReady(cfg: ImageCredentials): boolean {
  const { primary, fallback } = imageSlots(cfg);
  return imageSlotConfigured(cfg, primary) || Boolean(fallback && imageSlotConfigured(cfg, fallback));
}

/** The image API returns base64 JSON, so a byte cap on the untrusted body is the real memory boundary. */
async function boundedResponseText(response: Response): Promise<string> {
  const advertised = Number(response.headers.get("content-length"));
  if (Number.isFinite(advertised) && advertised > MAX_UPSTREAM_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => {});
    fail("Generated image exceeded the response limit", 502);
  }
  const reader = response.body?.getReader();
  if (!reader) return "";

  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let received = 0;
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        fail("Could not read the generated image response", 502);
      }
      const { done, value } = chunk;
      if (done) break;
      received += value.byteLength;
      if (received > MAX_UPSTREAM_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        fail("Generated image exceeded the response limit", 502);
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } finally {
    reader.releaseLock();
  }
}

/** null when the answer has an image entry but no inline data, such as a url only. */
function imagesApiImage(answer: unknown): string | null | undefined {
  const parsed = imagesApiResponseSchema.safeParse(answer);
  return parsed.success ? parsed.data.data[0]!.b64_json ?? null : undefined;
}

function unreached(error: unknown): boolean {
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === "string" && UNREACHED_CODES.has(code);
}

export async function generateImageWith(
  cfg: ImageCredentials,
  slot: ImageSlot,
  request: ImageRequest,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = IMAGE_GENERATION_TIMEOUT_MS,
  cancel?: AbortSignal,
): Promise<GeneratedImage> {
  if (!imageSlotConfigured(cfg, slot)) fail(PROVIDERS[slot.provider].missing, 409, true);
  const provider = slot.provider === "modelgo" ? await modelgoImages(slot.model, Boolean(request.edit || request.references?.length), fetchImpl)
    : slot.provider === "gemini" && geminiImageModel(slot.model) ? GEMINI_IMAGE_MODELS : PROVIDERS[slot.provider];
  const { edit } = request;
  const gpt26 = supportsImageComplexity(slot);
  const nativeEdit = Boolean(edit && gpt26 && provider.editUrl);
  if (nativeEdit && request.aspect) fail("Native edits retain the input shape. Omit aspect.", 400, true);
  if (nativeEdit && request.resolution) fail("Native edits retain the input size. Omit resolution.", 400, true);
  const references = edit && !nativeEdit
    ? [edit.image, ...(request.references ?? [])]
    : request.references?.length ? request.references : undefined;
  // What the model can be asked for: OpenRouter publishes it, the other providers declare it on their entry.
  // OpenRouter is asked only for something beyond the shapes every model has always taken, and an unreadable
  // catalog refuses nothing: OpenRouter clamps or refuses it itself.
  const quality = askedQuality(request);
  const beyondBasics = Boolean(request.resolution || request.outputFormat || (request.aspect && !BASE_ASPECTS.includes(request.aspect)) || references?.length);
  if (slot.provider === "openrouter" || beyondBasics || quality !== undefined) {
    const options = slot.provider === "openrouter"
      ? beyondBasics ? await openrouterImageCapabilities(slot.model, fetchImpl, cancel) : null
      : provider.optionsFor?.(slot.model) ?? provider.options;
    const problem = capabilitiesProblem(options, { aspect: request.aspect, resolution: request.resolution, outputFormat: request.outputFormat, references: references?.length });
    if (problem) fail(problem, 400, true);
    if (slot.provider !== "openrouter" && slot.provider !== "custom" && slot.provider !== "modelgo" && typeof quality === "string" && quality !== "auto") {
      const allowed = (provider.optionsFor?.(slot.model) ?? provider.options).quality;
      if (!allowed?.includes(quality)) fail(allowed ? `This model does not take the quality ${quality}. It takes: ${allowed.join(", ")}.` : "This model takes no quality choice; leave it out.", 400, true);
    }
  }
  if (edit && slot.provider === "openai" && request.resolution && !request.aspect) fail("An OpenAI edit with a resolution needs an aspect too. Give the source image's own, such as 3:2.", 400, true);
  const wire = provider.native ?? (references && provider.references);
  if (edit?.markup && !nativeEdit) fail("Markup editing needs a GPT-Image-2.6 model (Sunburst or Flare) on OpenAI", 409, true);
  if (edit && !nativeEdit && !wire) {
    fail(`${provider.name} cannot edit images; ${REFERENCE_PROVIDERS} can`, 409, true);
  }
  if (!edit && references && !wire) {
    fail(`${provider.name} cannot make an image from reference images; ${REFERENCE_PROVIDERS} can`, 409, true);
  }
  if (slot.provider === "higgsfield") {
    if (request.edit || request.gif) fail("Higgsfield makes new images only: no edits or animated GIFs", 409, true);
    return generateHiggsfieldImage({ model: slot.model, prompt: request.prompt, ...(request.aspect && { aspect: request.aspect as ImageAspect }) }, { ...(cancel && { signal: cancel }) });
  }

  const apiKey = imageProviderKey(cfg, slot.provider);
  if (request.gif && !gpt26) fail("Animated GIFs need a GPT-Image-2.6 model (Sunburst or Flare) on OpenAI", 409, true);
  if (request.gif && request.outputFormat) fail("An animated GIF takes no output_format; leave it out.", 400, true);
  const complexity = gpt26 ? cfg.imageGen?.complexity : undefined;
  const { frames, frameDurationMs } = request.gif ?? {};
  const gif = request.gif && {
    output_format: "gif", ...(frames && { frame_count: frames }), ...(frameDurationMs && { frame_duration_ms: frameDurationMs }),
  };
  const { size: plannedSize, ...params } = provider.body(request);
  const flexible = slot.provider === "openai" && flexibleOpenaiModel(slot.model);
  const keepsShape = Boolean(edit && !request.aspect && !request.resolution && plannedSize !== undefined && slot.provider === "openai");
  const generatedSize = keepsShape ? "auto" : flexible && (request.aspect || request.resolution) ? openaiFlexibleSize(request.aspect, request.resolution) : plannedSize;
  const extras = extraParams(request.params);
  const url = wire ? wire.url(slot) : (nativeEdit && provider.editUrl) || provider.url(cfg);
  const body = {
    model: slot.model, prompt: request.prompt, ...(nativeEdit ? params : { ...params, size: generatedSize }),
    ...extras, ...(request.draft && params.quality !== undefined && { quality: "low" }),
    ...(complexity && { complexity }), ...gif,
  };
  const payload = wire ? wire.body(body, references ?? [], request)
    : nativeEdit && edit ? multipart(body, [["image", edit.image, "image"], ...edit.markup ? [["markup", edit.markup, "markup.png"] as const] : []])
    : body;
  const headers: Record<string, string> = payload instanceof FormData ? {} : { "content-type": "application/json" };
  if (apiKey) Object.assign(headers, wire?.auth ? wire.auth(apiKey) : { authorization: `Bearer ${apiKey}` });

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const cancelled = () => cancel?.aborted === true && !timeoutSignal.aborted;
  const send = async (content: FormData | Record<string, unknown>): Promise<Response> => {
    try {
      return await fetchImpl(url, {
        method: "POST",
        headers,
        body: content instanceof FormData ? content : JSON.stringify(content),
        redirect: "error",
        signal: cancel ? AbortSignal.any([timeoutSignal, cancel]) : timeoutSignal,
      });
    } catch (error) {
      if (cancelled()) fail("Image generation was cancelled", 409);
      const timedOut = timeoutSignal.aborted || (error instanceof Error && error.name === "TimeoutError");
      if (timedOut) fail("Image generation timed out", 502);
      fail(`Could not reach ${provider.name} image generation`, 502, unreached(error));
    }
  };
  let response = await send(payload);

  // Some Custom gateways accept only size "auto" and reject every exact size, so a failed exact size gets one retry with "auto".
  if (!response.ok && slot.provider === "custom" && !NOT_STARTED_STATUSES.has(response.status)) {
    await response.body?.cancel().catch(() => undefined);
    // A retry that cannot connect keeps the exact size's error; only cancel and timeout end the call there.
    const retry = await send({ ...body, size: "auto" }).catch((error: unknown) => {
      if (cancel?.aborted || timeoutSignal.aborted) throw error;
      return undefined;
    });
    if (retry?.ok) response = retry;
    else await retry?.body?.cancel().catch(() => undefined);
  }

  if (!response.ok) {
    // Upstream errors can repeat authorization headers or signed URLs: return only the provider and status, or the sentence one
    // of its documented refusals reads as, never the body. A documented refusal comes before any work.
    const answer = await boundedResponseText(response).catch(() => "");
    const refused = provider.refusal?.(response.status, answer, slot.model);
    await response.body?.cancel().catch(() => undefined);
    fail(refused ?? `${provider.name} image generation failed (HTTP ${response.status}, model ${slot.model})`, response.status === 401 ? 401 : 502,
      refusedForModel(response.status, answer, Boolean(refused)));
  }

  let text: string;
  try {
    text = await boundedResponseText(response);
  } catch (error) {
    if (cancelled()) fail("Image generation was cancelled", 409);
    // When the timeout aborts the body after headers, undici may surface TimeoutError or AbortError; the signal decides.
    if (timeoutSignal.aborted || (error instanceof Error && error.name === "TimeoutError")) {
      fail("Image generation timed out", 502);
    }
    throw error;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text);
  } catch {
    fail(`${provider.name} returned an invalid image response`, 502);
  }
  const encoded = (wire?.image ?? imagesApiImage)(parsedJson);
  if (encoded === undefined) fail(`${provider.name} returned no generated image`, 502);
  if (!encoded) {
    // Never fetch a URL a provider returns; compatible gateways must answer with inline b64_json.
    fail(`${provider.name} image generation must return base64 image data (b64_json)`, 502);
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 !== 0) {
    fail(`${provider.name} returned invalid image data`, 502);
  }
  try {
    const image = decodeGeneratedImage(encoded);
    if (image.mime === "image/gif" && !request.gif) throw new Error("unsupported image format");
    return { bytes: image.bytes, mime: image.mime };
  } catch {
    fail(`${provider.name} returned invalid or oversized image data; expected PNG, JPEG, or WebP`, 502);
  }
}

export async function generateImage(
  cfg: ImageCredentials,
  request: ImageRequest,
  options: { slot?: "primary" | "fallback"; fetchImpl?: typeof fetch; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<GeneratedSlotImage> {
  const { primary, fallback } = imageSlots(cfg);
  const attempt = async (slot: ImageSlot, usedFallback: boolean): Promise<GeneratedSlotImage> => ({
    ...await generateImageWith(cfg, slot, request, options.fetchImpl, options.timeoutMs, options.signal),
    ...slot,
    usedFallback,
  });
  if (options.slot === "fallback") {
    if (!fallback) fail("No backup image provider is set", 409);
    return attempt(fallback, true);
  }
  try {
    return await attempt(primary, false);
  } catch (error) {
    if (!fallback || options.slot === "primary" || !shouldUseFallback(error)) throw error;
    const baseError = error instanceof Error ? error.message : String(error);
    try {
      return { ...await attempt(fallback, true), baseError };
    } catch (backupError) {
      if (!(backupError instanceof Error)) throw backupError;
      throw Object.assign(new Error(`${backupError.message}; the base first failed: ${baseError}`), {
        status: (backupError as { status?: unknown }).status,
      });
    }
  }
}
