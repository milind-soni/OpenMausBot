import type { ReadableStreamReadResult } from "node:stream/web";
import { z } from "zod";

import { IMAGE_DEFAULT_MODELS, IMAGE_PROVIDERS, looksLikeApiKey, supportsImageComplexity, normalizeImageGenerationUrl, type ImageComplexity, type ImageGenerationConfig, type ImageProvider } from "../shared/image-generation.ts";
import { CHATGPT_IMAGES_BASE, chatgptImageHeaders, samePersonAfterRenewal, type ChatGptSignIn } from "./chatgpt-image-sign-in.ts";
import { decodeGeneratedImage } from "./generated-image.ts";
import { generateHiggsfieldImage, higgsfieldReady } from "./higgsfield-mcp.ts";
import { mediaKey, type ConnectionCredentials, type KeySource } from "./media-connections.ts";
import { MODELGO_API, MODELGO_HOST, modelgoCatalog, modelgoImageApi, modelgoNotOffered, modelgoRefusal } from "./modelgo-media.ts";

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
  features?: { chatgptSignIn?: boolean };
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
  aspect?: ImageAspect;
  draft?: boolean;
  /** The ChatGPT sign-in's quality setting. */
  quality?: ImageComplexity;
  /** An animated GIF, from a GPT-Image-2.6 model only. */
  gif?: { frames?: number; frameDurationMs?: number };
  /** Changes `image` instead of making a new one; `markup` is a transparent PNG of marks drawn over it. GPT-Image-2.6 only. */
  edit?: { image: ImageInput; markup?: ImageInput };
  /** Images the new one is made from, such as a logo, a product shot or a character, in the order given. */
  references?: readonly ImageInput[];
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
const OPENAI_EDITS_URL = "https://api.openai.com/v1/images/edits";
const MODELGO_IMAGES_URL = `${MODELGO_API}/modelgo/images`;
/** ModelGo takes a request body up to 10 MiB, reference images included, on its unified and its OpenAI Images API
 * (docs/models/images/unified and /images/generations, read 2026-12-02). */
const MODELGO_BODY_MAX_BYTES = 10 * 2 ** 20;

/** How a provider's request carries reference images. */
interface ReferenceWire {
  url: (slot: ImageSlot, request: ImageRequest) => string;
  /** The request body, from the fields a plain generation sends and the references. */
  body: (plain: Record<string, unknown>, references: readonly ImageInput[], request: ImageRequest) => FormData | Record<string, unknown>;
  /** Headers carrying the key, when it is not a bearer token. */
  auth?: (key: string) => Record<string, string>;
  /** The answer's base64 image when it is not an Images API answer: undefined when there is none. */
  image?: (answer: unknown) => string | undefined;
}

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
  body: (_plain, references, request) => ({
    contents: [{ parts: [{ text: request.prompt }, ...references.map((image) => ({ inlineData: { mimeType: image.mime, data: image.bytes.toString("base64") } }))] }],
    generationConfig: { responseModalities: ["TEXT", "IMAGE"], imageConfig: { aspectRatio: request.aspect ?? "1:1" } },
  }),
  ...(auth ? { auth } : {}),
  // A thinking model may also return draft images as thought parts; the final image is the last other one.
  image: (answer) => geminiResponseSchema.safeParse(answer).data?.candidates[0]?.content?.parts.findLast((part) => part.inlineData && !part.thought)?.inlineData?.data,
});

const chatgptInputs = (request: ImageRequest) => [...request.edit ? [request.edit.image] : [], ...request.references ?? []];

/** The Codex backend's images API under a ChatGPT login: JSON on both routes, the images to change as data URLs. */
const CHATGPT_IMAGES: ReferenceWire = {
  url: (_slot, request) => `${CHATGPT_IMAGES_BASE}/${chatgptInputs(request).length ? "edits" : "generations"}`,
  body: (plain, _references, request) => {
    const images = chatgptInputs(request);
    return images.length ? { ...plain, images: images.map((image) => ({ image_url: dataUrl(image) })) } : plain;
  },
};

let chatgptSignIn: () => ChatGptSignIn | null = () => null;

/** Where the ChatGPT sign-in provider finds the login; until this is called it finds none. */
export function useChatGptImageSignIn(lookup: () => ChatGptSignIn | null): void {
  chatgptSignIn = lookup;
}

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
  /** Absent when the provider cannot make an image from reference images. */
  references?: ReferenceWire;
  /** The wire every request goes on, with reference images or without, when the provider has no Images API shape. */
  native?: ReferenceWire;
  /** The sentence a refusal the provider documents reads as; undefined for any other answer, whose body is never shown. */
  refusal?: (status: number, body: string, model: string) => string | undefined;
};

const PROVIDERS: Record<ImageProvider, ImageProviderEntry> = {
  openai: {
    name: "OpenAI",
    missing: "Add an OpenAI API key first",
    ownKey: (cfg) => cfg.imageGen?.key,
    connection: "openai",
    url: () => "https://api.openai.com/v1/images/generations",
    editUrl: OPENAI_EDITS_URL,
    body: (request) => ({ size: OPENAI_SIZES[request.aspect ?? "1:1"], quality: request.draft ? "low" : "auto", output_format: "webp" }),
    references: imageEdits(OPENAI_EDITS_URL),
  },
  xai: {
    name: "xAI",
    missing: "Add an xAI API key first",
    connection: "xai",
    url: () => "https://api.x.ai/v1/images/generations",
    body: (request) => ({ response_format: "b64_json", aspect_ratio: request.aspect ?? "1:1" }),
    // Multi-image editing takes up to five source images.
    references: { url: () => "https://api.x.ai/v1/images/edits", body: (plain, references) => ({ ...plain, images: references.map((image) => ({ type: "image_url", url: dataUrl(image) })) }) },
  },
  gemini: {
    name: "Gemini",
    missing: "Add a Gemini API key first",
    ownKey: (cfg) => cfg.imageGen?.geminiKey,
    connection: "gemini",
    // Google's OpenAI-compatible route; the native API has no stable Images shape.
    url: () => "https://generativelanguage.googleapis.com/v1beta/openai/images/generations",
    body: (request) => ({ response_format: "b64_json", size: OPENAI_SIZES[request.aspect ?? "1:1"], n: 1 }),
    // The OpenAI-compatible route takes no input images, so references go to the native generateContent.
    references: geminiGenerateContent("https://generativelanguage.googleapis.com/v1beta", (key) => ({ "x-goog-api-key": key })),
  },
  openrouter: {
    name: "OpenRouter",
    missing: "Add an OpenRouter API key first",
    connection: "openrouter",
    url: () => "https://openrouter.ai/api/v1/images",
    body: (request) => ({ aspect_ratio: request.aspect ?? "1:1" }),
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
    body: (request) => ({ response_format: "b64_json", size: OPENAI_SIZES[request.aspect ?? "1:1"], n: 1 }),
    references: underModelgoLimit({ url: () => MODELGO_IMAGES_URL, body: (plain, references) => ({ ...plain, input_references: inputReferences(references) }) }),
    refusal: (status, body, model) => modelgoRefusal(status, body, model, "image"),
  },
  higgsfield: {
    name: "Higgsfield",
    missing: "Connect Higgsfield in Plugins first",
    url: () => "",
    body: () => ({}),
  },
  chatgpt: {
    name: "ChatGPT sign-in",
    missing: "Sign in to Codex with ChatGPT first, in Settings → AI → Providers",
    url: () => `${CHATGPT_IMAGES_BASE}/generations`,
    body: (request) => ({ size: OPENAI_SIZES[request.aspect ?? "1:1"], quality: request.draft ? "low" : request.quality ?? "medium", n: 1, background: "opaque" }),
    native: CHATGPT_IMAGES,
    refusal: (status) => status === 429 ? "Your ChatGPT plan's image limit is reached for now; try again later or use another image provider"
      : status === 403 ? "ChatGPT refused images for this account (HTTP 403): its plan may not include image generation" : undefined,
  },
  custom: {
    name: "Custom",
    missing: "Set a valid custom image API URL and model first",
    ownKey: (cfg) => cfg.imageGen?.customApiKey,
    url: (cfg) => `${customImageUrl(cfg)}/images/generations`,
    body: (request) => ({ response_format: "b64_json", size: OPENAI_SIZES[request.aspect ?? "1:1"], n: 1 }),
  },
};

/** Gemini's image models on Google's own API (https://ai.google.dev/gemini-api/docs/image-generation, read 2026-12-02): the
 * native generateContent, references or not. The OpenAI-compatible images route is not documented to serve them; it stays for
 * any other model typed for Gemini (Imagen). */
const GEMINI_IMAGE_MODELS: ImageProviderEntry = { ...PROVIDERS.gemini, native: PROVIDERS.gemini.references };
const geminiImageModel = (model: string) => model.startsWith("gemini-");

const modelgoEdits = imageEdits(`${MODELGO_API}/images/edits`);
/** A model ModelGo offers on its OpenAI Images API rather than its unified one (https://modelgo.ai/docs/models/images/generations,
 * read 2026-12-02): OpenAI's requests on ModelGo's address, without WebP, which it refuses, and without input_fidelity. */
const MODELGO_OPENAI_IMAGES: ImageProviderEntry = {
  ...PROVIDERS.modelgo,
  url: () => `${MODELGO_API}/images/generations`,
  body: (request) => ({ response_format: "b64_json", size: OPENAI_SIZES[request.aspect ?? "1:1"], quality: request.draft ? "low" : "auto", n: 1 }),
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
  // A key saved as a model before saves were checked is never sent or shown: the slot acts as if no model was typed.
  const keys = new Set(IMAGE_PROVIDERS.map((provider) => imageProviderKey(cfg, provider)).filter(Boolean));
  const usable = (model?: string) => {
    const id = model?.trim() ?? "";
    return id && !keys.has(id) && !looksLikeApiKey(id) ? id : "";
  };
  // Custom has no default model, so a Custom slot saved without one uses the last model typed for Custom.
  const resolveSlot = (provider: ImageProvider, model?: string): ImageSlot => ({
    provider,
    model: usable(model) || (provider === "custom" ? usable(cfg.imageGen?.customModel) : "") || IMAGE_DEFAULT_MODELS[provider],
  });
  const saved = cfg.imageGen?.primary;
  const backup = cfg.imageGen?.fallback;
  const keepsEarlierSetup = Boolean(backup || customImageUrl(cfg) || imageProviderKey(cfg, "custom"));
  const primary = saved ? resolveSlot(saved.provider, saved.model)
    : resolveSlot(cfg.imageGen?.provider ?? IMAGE_AUTO_ORDER.find((provider) => imageProviderKey(cfg, provider)) ?? (!keepsEarlierSetup && chatgptSignIn() ? "chatgpt" : "openai"));
  const fallback = backup ? resolveSlot(backup.provider, backup.model) : null;
  const same = fallback && fallback.provider === primary.provider && fallback.model === primary.model;
  return { primary, fallback: same ? null : fallback };
}

/** The person chose an image provider in Settings: their base (and backup) make every image. Otherwise Settings show
 * Automatic and the media router picks each image's model. */
export const imageChosenInSettings = (cfg: ImageCredentials): boolean => Boolean(cfg.imageGen?.primary || cfg.imageGen?.provider);

export function primaryImageSlot(cfg: ImageCredentials): ImageSlot {
  return imageSlots(cfg).primary;
}

export function imageSlotConfigured(cfg: ImageCredentials, slot: ImageSlot): boolean {
  if (slot.provider === "custom") return Boolean(customImageUrl(cfg) && slot.model);
  if (slot.provider === "higgsfield") return higgsfieldReady() && Boolean(slot.model);
  if (slot.provider === "chatgpt") return Boolean(chatgptSignIn() && slot.model);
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
  const provider = slot.provider === "modelgo" ? await modelgoImages(slot.model, Boolean(request.references?.length), fetchImpl)
    : slot.provider === "gemini" && geminiImageModel(slot.model) ? GEMINI_IMAGE_MODELS : PROVIDERS[slot.provider];
  const { edit } = request;
  const references = request.references?.length ? request.references : undefined;
  const wire = provider.native ?? (references && provider.references);
  if (references && !wire) {
    fail(`${provider.name} cannot make an image from reference images; ${REFERENCE_PROVIDERS} can`, 409, true);
  }
  if (slot.provider === "higgsfield") {
    if (request.edit || request.gif) fail("Higgsfield makes new images only: no edits or animated GIFs", 409, true);
    return generateHiggsfieldImage({ model: slot.model, prompt: request.prompt, ...(request.aspect && { aspect: request.aspect }) }, { ...(cancel && { signal: cancel }) });
  }

  const apiKey = imageProviderKey(cfg, slot.provider);
  const gpt26 = supportsImageComplexity(slot);
  if (request.gif && !gpt26) fail("Animated GIFs need a GPT-Image-2.6 model (Sunburst or Flare) on OpenAI", 409, true);
  const complexity = gpt26 ? cfg.imageGen?.complexity : undefined;
  const { frames, frameDurationMs } = request.gif ?? {};
  const gif = request.gif && {
    output_format: "gif", ...(frames && { frame_count: frames }), ...(frameDurationMs && { frame_duration_ms: frameDurationMs }),
  };
  const chatgpt = slot.provider === "chatgpt";
  if (edit && !(gpt26 && provider.editUrl) && !chatgpt) fail("Editing an image needs a GPT-Image-2.6 model (Sunburst or Flare) on OpenAI, or the ChatGPT sign-in", 409, true);
  if (chatgpt && edit?.markup) fail("The ChatGPT sign-in edits an image from words only; marks drawn over it need a GPT-Image-2.6 model on OpenAI", 409, true);
  const { size: generatedSize, ...params } = provider.body(chatgpt ? { ...request, quality: cfg.imageGen?.chatgptQuality } : request);
  const url = wire ? wire.url(slot, request) : (edit && provider.editUrl) || provider.url(cfg);
  const body = {
    model: slot.model, prompt: request.prompt, ...(edit ? params : { ...params, size: generatedSize }),
    ...(complexity && { complexity }), ...gif,
  };
  const payload = wire ? wire.body(body, references ?? [], request)
    : edit ? multipart(body, [["image", edit.image, "image"], ...edit.markup ? [["markup", edit.markup, "markup.png"] as const] : []])
    : body;
  const headers: Record<string, string> = payload instanceof FormData ? {} : { "content-type": "application/json" };
  if (apiKey) Object.assign(headers, wire?.auth ? wire.auth(apiKey) : { authorization: `Bearer ${apiKey}` });
  let signIn = chatgpt ? chatgptSignIn() : null;
  if (chatgpt && !signIn) fail(provider.missing, 409, true);
  if (signIn) Object.assign(headers, chatgptImageHeaders(signIn));

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = cancel ? AbortSignal.any([timeoutSignal, cancel]) : timeoutSignal;
  const cancelled = () => cancel?.aborted === true && !timeoutSignal.aborted;
  const stopIfAborted = () => {
    if (cancelled()) fail("Image generation was cancelled", 409);
    if (timeoutSignal.aborted) fail("Image generation timed out", 502);
  };
  const send = async (content: FormData | Record<string, unknown>): Promise<Response> => {
    try {
      return await fetchImpl(url, {
        method: "POST",
        headers,
        body: content instanceof FormData ? content : JSON.stringify(content),
        redirect: "error",
        signal,
      });
    } catch (error) {
      if (cancelled()) fail("Image generation was cancelled", 409);
      const timedOut = timeoutSignal.aborted || (error instanceof Error && error.name === "TimeoutError");
      if (timedOut) fail("Image generation timed out", 502);
      fail(`Could not reach ${provider.name} image generation`, 502, unreached(error));
    }
  };
  if (signIn?.expired) {
    const before = signIn;
    await before.refresh(signal).catch(() => undefined);
    stopIfAborted();
    const renewed = chatgptSignIn();
    if (!renewed || renewed.expired || !samePersonAfterRenewal(before, renewed)) {
      fail("Your ChatGPT sign-in has expired and Codex could not renew it. Sign in to Codex with ChatGPT again, in Settings → AI → Providers", 401, true);
    }
    signIn = renewed;
    Object.assign(headers, chatgptImageHeaders(renewed));
  }
  if (signIn) {
    const confirmed = await signIn.confirm(signal).catch(() => false);
    stopIfAborted();
    if (!confirmed) fail("Codex could not confirm that the ChatGPT login in its auth.json is the one it is signed in with now. Sign in to Codex with ChatGPT again, in Settings → AI → Providers", 401, true);
  }
  let response = await send(payload);

  if (signIn && response.status === 401) {
    await response.body?.cancel().catch(() => undefined);
    await signIn.refresh(signal).catch(() => undefined);
    stopIfAborted();
    const renewed = chatgptSignIn();
    if (renewed && !samePersonAfterRenewal(signIn, renewed)) {
      fail("The ChatGPT login changed to another account while it was being renewed; the image was not sent again. Try again", 401, true);
    }
    if (!renewed || renewed.token === signIn.token) {
      fail("ChatGPT refused the sign-in and Codex could not renew it. Sign in to Codex with ChatGPT again, in Settings → AI → Providers", 401, true);
    }
    Object.assign(headers, chatgptImageHeaders(renewed));
    response = await send(payload);
  }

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
    // The Codex backend's id for the request, which its support asks for; never a credential.
    const requestId = signIn ? response.headers.get("x-codex-imagegen-request-id")?.match(/^[\w-]{1,100}$/)?.[0] : undefined;
    const reason = refused ?? `${provider.name} image generation failed (HTTP ${response.status}, model ${slot.model})`;
    fail(requestId ? `${reason} (request ${requestId})` : reason, response.status === 401 ? 401 : 502,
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
