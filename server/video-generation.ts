import { randomUUID } from "node:crypto";
import { open, rm } from "node:fs/promises";
import { z } from "zod";

import type { MediaConnection } from "../shared/media-connections.ts";
import { VIDEO_DEFAULT_MODELS, VIDEO_PROVIDERS, type VideoGenerationConfig, type VideoProvider } from "../shared/video-generation.ts";
import { refusedForModel, type ImageInput } from "./image-generation.ts";
import { fetchPastLimit } from "./drivers/openai-chat-fetch.ts";
import { connectionKey, type ConnectionCredentials } from "./media-connections.ts";
import { MODELGO_API, MODELGO_HOST, modelgoCatalog, modelgoModels, modelgoNotOffered, modelgoRefusal, modelgoVideoApi, modelgoVideoModel } from "./modelgo-media.ts";

export const VIDEO_DEADLINE_MS = 14 * 60_000;
/** With the download: inside the 960 s an engine waits on one agents tool call (AGENTS_TOOL_TIMEOUT_SECONDS). */
const VIDEO_TOTAL_MS = 15.5 * 60_000;
export const VIDEO_MAX_BYTES = 250 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60_000;
const CATALOG_TIMEOUT_MS = 10_000;
const CATALOG_TTL_MS = 60 * 60_000;
const CATALOG_FAILED_TTL_MS = 60_000;
const RETRY_AFTER_MAX_MS = 120_000;
const ERROR_MAX_CHARS = 300;

export interface VideoCredentials extends ConnectionCredentials {
  videoGen?: VideoGenerationConfig;
}

export type FrameType = "first_frame" | "last_frame";
const FRAME_TYPES: readonly string[] = ["first_frame", "last_frame"];

/** One model of a provider's catalog, parsed where it arrives: only what a request and its price need. */
export interface VideoModel {
  id: string;
  name: string;
  /** Clip lengths in seconds, shortest first. */
  durations: number[];
  /** As the provider spells them: "720p", "4K". */
  resolutions: string[];
  aspects: string[];
  frames: FrameType[];
  /** Whether a clip has sound when the request does not say; null when the provider does not declare it. */
  audioDefault: boolean | null;
  /** Dollars per unit by SKU name, cents already converted. */
  skus: Record<string, number>;
  /** Dollars a second for a provider that prices clips by its own tiers instead of SKUs; null when none fits the clip. */
  rate?: (clip: { resolution: string; audio: boolean | null }, imageToVideo: boolean) => number | null;
}

const catalogEntrySchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().nullish(),
  supported_durations: z.array(z.number()).nullish(),
  supported_resolutions: z.array(z.string()).nullish(),
  supported_aspect_ratios: z.array(z.string()).nullish(),
  supported_frame_images: z.array(z.string()).nullish(),
  generate_audio: z.boolean().nullish(),
  pricing_skus: z.record(z.string(), z.union([z.string(), z.number()])).nullish(),
});

/** OpenRouter's `GET /api/v1/videos/models` body; null when it is not a catalog. Entries it cannot read are left out. */
export function parseVideoCatalog(body: unknown): VideoModel[] | null {
  const list = z.object({ data: z.array(z.unknown()) }).safeParse(body);
  if (!list.success) return null;
  return list.data.data.flatMap((raw) => {
    const entry = catalogEntrySchema.safeParse(raw);
    if (!entry.success) return [];
    const skus: Record<string, number> = {};
    for (const [sku, value] of Object.entries(entry.data.pricing_skus ?? {})) {
      // A blank price is no price: Number("") is 0, which would make the clip free and leave it off the daily cap.
      const amount = typeof value === "string" && !value.trim() ? Number.NaN : Number(value);
      // OpenRouter prices in dollars, except the SKUs whose name says cents.
      if (Number.isFinite(amount) && amount >= 0) skus[sku] = sku.includes("cents") ? amount / 100 : amount;
    }
    return [{
      id: entry.data.id,
      name: entry.data.name?.trim() || entry.data.id,
      durations: [...new Set((entry.data.supported_durations ?? []).filter((seconds) => Number.isInteger(seconds) && seconds > 0))].sort((a, b) => a - b),
      resolutions: entry.data.supported_resolutions ?? [],
      aspects: entry.data.supported_aspect_ratios ?? [],
      frames: (entry.data.supported_frame_images ?? []).filter((frame): frame is FrameType => FRAME_TYPES.includes(frame)),
      audioDefault: entry.data.generate_audio ?? null,
      skus,
    }];
  });
}

/** What a bot asked for, before it is fitted to a model. */
export interface VideoAsk {
  seconds?: number;
  aspect?: string;
  resolution?: string;
  audio?: boolean;
  frames: readonly FrameType[];
  references: number;
}

/** The settings a clip is made with, all ones the model lists, and what they cost. */
export interface VideoSettings {
  model: string;
  seconds: number;
  resolution: string;
  aspect: string;
  /** Whether the clip has sound; null when that is left to a model that does not declare its default. */
  audio: boolean | null;
  /** The sound the bot asked for; absent leaves it to the model. */
  askedAudio?: boolean;
  usd: number;
}

function resolutionHeight(resolution: string): number | null {
  const lines = /^(\d{3,4})p$/i.exec(resolution);
  if (lines) return Number(lines[1]);
  const thousands = /^(\d)k$/i.exec(resolution);
  return thousands ? ({ 2: 1440, 4: 2160 } as Record<string, number>)[thousands[1]!] ?? null : null;
}

function pixels(resolution: string, aspect: string): number | null {
  const short = resolutionHeight(resolution);
  const ratio = /^(\d+):(\d+)$/.exec(aspect);
  if (!short || !ratio) return null;
  const [a, b] = [Number(ratio[1]), Number(ratio[2])];
  return a && b ? short * Math.round(short * Math.max(a, b) / Math.min(a, b)) : null;
}

/** The rate for a resolution and sound, from the most specific SKU listed: this resolution before the unsuffixed rate, and
 * within each the asked sound, then no sound named, then the other sound, so a missing SKU never reads as free. */
function skuRate(skus: Record<string, number>, base: string, resolution: string, audio: boolean | null): number | undefined {
  const sounds = audio === false ? ["_without_audio", "", "_with_audio"] : ["_with_audio", "", "_without_audio"];
  const size = `_${resolution.toLowerCase()}`;
  for (const suffix of [size, ""]) {
    for (const sound of sounds) {
      const rate = skus[`${base}${sound}${suffix}`] ?? skus[`${base}${suffix}${sound}`];
      if (rate !== undefined) return rate;
    }
  }
  return undefined;
}

const PER_SECOND_SKUS = ["duration_seconds", "cents_per_second_output", "cents_per_video_output_second"];
/** Seedance bills tokens: width x height x 24 frames x seconds / 1024. */
const TOKEN_SKU = "video_tokens";

/** Dollars a clip is expected to cost from the model's listed SKUs; null when no SKU prices it. */
export function estimateVideoUsd(model: VideoModel, clip: { seconds: number; resolution: string; aspect: string; audio: boolean | null }, images = { frames: 0, references: 0 }): number | null {
  if (model.rate) {
    const rate = model.rate(clip, images.frames > 0);
    return rate === null ? null : rate * clip.seconds;
  }
  // HeyGen lists dearer `long_` and `reference_` rates beside the plain one without saying when each starts: take the dearest that could apply.
  const variants = [...(images.references ? ["long_reference_", "reference_"] : []), "long_", ""];
  const dearest = (base: string) => {
    const rates = variants.map((variant) => skuRate(model.skus, `${variant}${base}`, clip.resolution, clip.audio)).filter((rate) => rate !== undefined);
    return rates.length ? Math.max(...rates) : undefined;
  };
  let usd: number | undefined;
  for (const base of PER_SECOND_SKUS) {
    const rate = dearest(base);
    if (rate !== undefined) { usd = rate * clip.seconds; break; }
  }
  if (usd === undefined) {
    const rate = skuRate(model.skus, TOKEN_SKU, clip.resolution, clip.audio);
    const area = pixels(clip.resolution, clip.aspect);
    if (rate === undefined || area === null) return null;
    usd = rate * area * 24 * clip.seconds / 1024;
  }
  usd += (images.frames + images.references) * (model.skus.cents_per_image_input ?? 0);
  usd += images.references * (model.skus.reference_images ?? model.skus.reference_input_images ?? 0);
  return Math.max(usd, model.skus.minimum_cents_per_generation ?? 0);
}

const inWords = (values: readonly (string | number)[]) => values.join(", ");

/** The asked clip fitted to what the model lists, or a sentence saying why it cannot be made. */
export function planVideo(model: VideoModel, ask: VideoAsk): VideoSettings | string {
  if (!model.durations.length || !model.resolutions.length || !model.aspects.length) {
    return `${model.id} cannot make a clip from a prompt here: its catalog entry lists no clip lengths, sizes or shapes, so its price cannot be worked out. Use another model.`;
  }
  const aspect = ask.aspect ?? "16:9";
  if (!model.aspects.includes(aspect)) return `${model.id} does not make ${aspect} clips. It makes: ${inWords(model.aspects)}.`;
  const unsupported = ask.frames.find((frame) => !model.frames.includes(frame));
  if (unsupported) {
    return `${model.id} does not take a ${unsupported.replace("_", " ")}. ${model.frames.length ? `It takes: ${inWords(model.frames.map((frame) => frame.replace("_", " ")))}.` : "It takes no frame images."}`;
  }
  const asked = ask.seconds ?? 5;
  const seconds = model.durations.find((each) => each >= asked) ?? model.durations.at(-1)!;
  const wanted = resolutionHeight(ask.resolution ?? "720p") ?? 720;
  const distance = (resolution: string) => Math.abs((resolutionHeight(resolution) ?? Number.MAX_SAFE_INTEGER) - wanted);
  const resolution = model.resolutions.reduce((best, each) => distance(each) < distance(best) ? each : best);
  const audio = ask.audio ?? model.audioDefault;
  const usd = estimateVideoUsd(model, { seconds, resolution, aspect, audio }, { frames: ask.frames.length, references: ask.references });
  if (usd === null) return `The price of a ${resolution} clip from ${model.id} cannot be worked out from its catalog entry, so nothing was made. Use another model.`;
  return { model: model.id, seconds, resolution, aspect, audio, ...(ask.audio !== undefined ? { askedAudio: ask.audio } : {}), usd };
}

export const usdText = (usd: number) => `$${usd.toFixed(2)}`;

export function videoSettingsText(settings: VideoSettings): string {
  const sound = settings.audio === null ? "" : settings.audio ? ", with audio" : ", without audio";
  return `${settings.seconds} s, ${settings.resolution}, ${settings.aspect}${sound}`;
}

/** Everything a provider needs to start one clip. */
export interface VideoOrder {
  settings: VideoSettings;
  prompt: string;
  frames: ReadonlyArray<{ type: FrameType; image: ImageInput }>;
  references: readonly ImageInput[];
}

/** How one clip ended. Only `refused` is certain to have cost nothing. */
export type VideoOutcome =
  /** The clip is in the file. `usd` is the provider's own charge, null when it did not say; `seconds` its length, when it said. */
  | { kind: "made"; mime: "video/mp4" | "video/webm"; usd: number | null; seconds?: number }
  /** The provider turned the request down before any job started. `elsewhere`: for this key or model alone (no key or credit,
   * a rate limit, a model or option it lacks), never for the prompt, so another model may make the clip. */
  | { kind: "refused"; status: number; error: string; elsewhere?: true }
  /** A job ran and ended without a clip in the file. */
  | { kind: "failed"; error: string; usd: number | null }
  /** Nobody knows how the job ended: a paid one may exist, so it is never sent again. */
  | { kind: "may-bill"; error: string };

/** `failed` when the provider answered the order itself without a clip. */
type Submitted = { job: string } | Extract<VideoOutcome, { kind: "refused" | "may-bill" | "failed" }>;
type Polled =
  | { state: "running"; retryAfterMs?: number }
  | { state: "completed"; url: string; usd: number | null; seconds?: number }
  /** `usd`: what the provider says it charged for the job that ended, when it says. */
  | { state: "ended"; error: string; usd?: number }
  | { state: "lost"; error: string };

export interface VideoProviderEntry {
  name: string;
  defaultModel: string;
  /** The models with what they make and cost, the ones `key` may call when the provider says: live and kept for an hour, or a
   * fixed list; null when it could not be loaded. */
  catalog(key: string): Promise<VideoModel[] | null>;
  submit(key: string, order: VideoOrder, signal: AbortSignal): Promise<Submitted>;
  poll(key: string, job: string, signal: AbortSignal): Promise<Polled>;
  /** Writes the clip to `file`; a sentence when it could not. */
  download(key: string, url: string, file: string, signal: AbortSignal, timeoutMs: number): Promise<{ mime: "video/mp4" | "video/webm" } | string>;
}

/** Security: an address a key or a download may go to: https on the provider's own domain or a subdomain of it, nothing else. */
function httpsOn(raw: string, domain: string): URL | null {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || url.username || url.password) return null;
  return host === domain || host.endsWith(`.${domain}`) ? url : null;
}

export const openrouterKeyedUrl = (raw: string) => httpsOn(raw, "openrouter.ai");

type SendFetch = (url: string, init: RequestInit) => Promise<Response>;
type KeyedInit = { method?: string; body?: string; headers?: Record<string, string>; timeoutMs?: number };
type KeyedFetch = (raw: string, key: string, signal: AbortSignal, init?: KeyedInit) => Promise<Response | null>;

/** Security: every request that carries a key goes through one of these. The address must be on the provider's own domain,
 * and a redirect is never followed, so the key is not replayed to another host. null when the address is not the provider's. */
function keyedFetch(fetchImpl: SendFetch, domain: string, auth: (key: string) => Record<string, string>): KeyedFetch {
  return async (raw, key, signal, init = {}) => {
    const url = httpsOn(raw, domain);
    if (!url) return null;
    return fetchImpl(url.href, {
      method: init.method,
      body: init.body,
      headers: { ...init.headers, ...auth(key), ...(init.body ? { "content-type": "application/json" } : {}) },
      redirect: "manual",
      signal: AbortSignal.any([signal, AbortSignal.timeout(init.timeoutMs ?? REQUEST_TIMEOUT_MS)]),
    });
  };
}

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const oneLine = (text: string, key: string) => text.replaceAll(key, "[key]").replace(/\s+/g, " ").trim().slice(0, ERROR_MAX_CHARS);
const dataUrl = (image: ImageInput) => `data:${image.mime};base64,${image.bytes.toString("base64")}`;
const said = (error: unknown) => typeof error === "string" ? error : typeof (error as { message?: unknown } | null)?.message === "string" ? (error as { message: string }).message : "";
const notSent = (why: string): Submitted => ({ kind: "refused", status: 400, error: `No clip was made and nothing was charged: ${why}`, elsewhere: true });

/** Sends one order and reads the answer the way every provider bills it: a 4xx is not billed; a 5xx, an answer that cannot be
 * read, or no answer at all can leave a paid job running, so the order is never sent again. `explain` reads a 4xx's body as the
 * sentence a refusal the provider documents reads as; otherwise the body is read only to tell a refusal of the model or key from
 * one of the prompt, and never shown. */
async function sendOrder(name: string, model: string, signal: AbortSignal, send: () => Promise<Response | null>, read: (body: unknown) => Submitted | null,
  explain?: (status: number, body: string) => string | undefined): Promise<Submitted> {
  const unknown = (what: string): Submitted => ({ kind: "may-bill", error: `${name} ${what} when the clip was sent (model ${model}), so a job may have started` });
  let response: Response | null;
  try {
    response = await send();
  } catch {
    return unknown(signal.aborted ? "was not heard from before the call was stopped" : "did not answer");
  }
  if (!response) return { kind: "refused", status: 500, error: "The clip was not sent.", elsewhere: true };
  // A timeout (408) or conflict (409) does not say the job was not made, so it is read like a 5xx.
  if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 409) {
    const body = await response.text().catch(() => "");
    const explained = explain?.(response.status, body);
    await response.body?.cancel().catch(() => undefined);
    const elsewhere = refusedForModel(response.status, body, Boolean(explained)) ? { elsewhere: true as const } : {};
    if (explained) return { kind: "refused", status: response.status === 401 ? 401 : 502, error: `No clip was made and nothing was charged: ${explained}`, ...elsewhere };
    const why = ({ 401: `${name} refused the key`, 402: `the ${name} balance or key limit does not cover this clip`, 429: `${name} is rate limiting this key` } as Record<number, string>)[response.status]
      ?? `${name} turned the request down`;
    return { kind: "refused", status: response.status === 401 ? 401 : 502, error: `No clip was made and nothing was charged: ${why} (HTTP ${response.status}, model ${model}).`, ...elsewhere };
  }
  const accepted = response.ok ? read(await response.json().catch(() => null)) : null;
  if (accepted) return accepted;
  await response.body?.cancel().catch(() => undefined);
  return unknown(response.ok ? "gave an answer that could not be read" : `answered HTTP ${response.status}`);
}

/** A status answer that is not the job's own: a 429 or 5xx is waited out, anything else unreadable loses the job. null when it should be read. */
async function unreadPoll(name: string, response: Response): Promise<Polled | null> {
  if (response.ok) return null;
  await response.body?.cancel().catch(() => undefined);
  if (response.status !== 429 && response.status < 500) return { state: "lost", error: `${name} could not say how the job is going (HTTP ${response.status})` };
  const retryAfter = response.headers.get("retry-after") ?? "";
  const seconds = Number(retryAfter);
  const httpDate = /^[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/.test(retryAfter) ? `${retryAfter} GMT` : retryAfter;
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(httpDate) - Date.now();
  return { state: "running", ...(delay > 0 ? { retryAfterMs: Math.min(delay, RETRY_AFTER_MAX_MS) } : {}) };
}

/** Writes a clip's bytes to `file`, up to the size cap; a sentence when it could not. */
async function saveClip(name: string, response: Response, file: string): Promise<{ mime: "video/mp4" | "video/webm" } | string> {
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    return `the clip could not be downloaded from ${name} (HTTP ${response.status})`;
  }
  const handle = await open(file, "wx", 0o600);
  let bytes = 0;
  try {
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > VIDEO_MAX_BYTES) return `the clip is over ${VIDEO_MAX_BYTES / 1024 / 1024} MB, so it was not saved`;
      let offset = 0;
      while (offset < chunk.byteLength) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
        if (bytesWritten <= 0) throw new Error("file write made no progress");
        offset += bytesWritten;
      }
    }
  } catch {
    return `the clip stopped arriving while it was downloaded from ${name}`;
  } finally {
    await handle.close();
  }
  if (!bytes) return `${name} sent an empty clip`;
  return { mime: response.headers.get("content-type")?.toLowerCase().includes("webm") ? "video/webm" : "video/mp4" };
}

/** OpenRouter's and ModelGo's unified video request: the same field names, images inline as data URIs. */
function unifiedVideoBody({ settings, prompt, frames, references }: VideoOrder): string {
  return JSON.stringify({
    model: settings.model, prompt, duration: settings.seconds, resolution: settings.resolution, aspect_ratio: settings.aspect,
    ...(settings.askedAudio !== undefined ? { generate_audio: settings.askedAudio } : {}),
    ...(frames.length ? { frame_images: frames.map((frame) => ({ type: "image_url", image_url: { url: dataUrl(frame.image) }, frame_type: frame.type })) } : {}),
    ...(references.length ? { input_references: references.map((image) => ({ type: "image_url", image_url: { url: dataUrl(image) } })) } : {}),
  });
}

/** Security: a clip address that is itself the credential (a signed or capability link) is fetched without the key, only over https
 * on the provider's own domain, and never across a redirect; it is never put in a message. */
function linkDownload(fetchImpl: typeof fetch, name: string, domain: string): VideoProviderEntry["download"] {
  return async (_key, raw, file, signal, timeoutMs) => {
    const url = httpsOn(raw, domain);
    if (!url) return `${name} gave a download address that is not on ${domain}, so the clip was not fetched`;
    try {
      return await saveClip(name, await fetchImpl(url, { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) }), file);
    } catch {
      return `the clip could not be downloaded from ${name}`;
    }
  };
}

const submittedSchema = z.object({ polling_url: z.string().min(1) });
const polledSchema = z.object({
  status: z.string(),
  unsigned_urls: z.array(z.string()).nullish(),
  usage: z.object({ cost: z.number().nullish() }).nullish(),
  error: z.unknown().optional(),
});

function openrouterVideo(fetchImpl: typeof fetch): VideoProviderEntry {
  const OPENROUTER = "https://openrouter.ai/api/v1";
  const keyed = keyedFetch(fetchImpl, "openrouter.ai", bearer);
  let cached: { at: number; models: VideoModel[] | null } | null = null;

  return {
    name: "OpenRouter",
    defaultModel: VIDEO_DEFAULT_MODELS.openrouter,

    async catalog() {
      if (cached && Date.now() - cached.at < (cached.models ? CATALOG_TTL_MS : CATALOG_FAILED_TTL_MS)) return cached.models;
      let models: VideoModel[] | null = null;
      try {
        const response = await fetchImpl(`${OPENROUTER}/videos/models`, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS) });
        if (response.ok) models = parseVideoCatalog(await response.json());
        else await response.body?.cancel().catch(() => undefined);
      } catch {
        models = null;
      }
      cached = { at: Date.now(), models };
      return models;
    },

    submit(key, order, signal) {
      const body = unifiedVideoBody(order);
      return sendOrder("OpenRouter", order.settings.model, signal, () => keyed(`${OPENROUTER}/videos`, key, signal, { method: "POST", body }), (answer) => {
        const accepted = submittedSchema.safeParse(answer);
        return accepted.success ? { job: accepted.data.polling_url } : null;
      });
    },

    async poll(key, job, signal) {
      let response: Response | null;
      try {
        response = await keyed(job, key, signal);
      } catch {
        return { state: "running" };
      }
      if (!response) return { state: "lost", error: "OpenRouter gave a status address that is not on openrouter.ai, so the job was not followed" };
      const unread = await unreadPoll("OpenRouter", response);
      if (unread) return unread;
      const polled = polledSchema.safeParse(await response.json().catch(() => null));
      if (!polled.success) return { state: "lost", error: `OpenRouter could not say how the job is going (HTTP ${response.status})` };
      const { status, unsigned_urls: urls, usage, error } = polled.data;
      if (status === "completed") {
        return urls?.[0] ? { state: "completed", url: urls[0], usd: usage?.cost ?? null } : { state: "lost", error: "OpenRouter finished the job without a clip to download" };
      }
      if (status === "failed" || status === "cancelled" || status === "expired") {
        return { state: "ended", error: `The clip ${status}${said(error) ? `: ${oneLine(said(error), key)}` : ""}` };
      }
      return { state: "running" };
    },

    async download(key, url, file, signal, timeoutMs) {
      let response: Response | null;
      try {
        response = await keyed(url, key, signal, { timeoutMs });
      } catch {
        return "the clip could not be downloaded from OpenRouter";
      }
      if (!response) return "OpenRouter gave a download address that is not on openrouter.ai, so the clip was not fetched";
      return saveClip("OpenRouter", response, file);
    },
  };
}

const seconds = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);

/** Google lists no video catalog, so this is https://aistudio.google.com/docs/omni and /docs/pricing as read on 2026-12-01:
 * 3 to 15 s with sound, and dollars a second by size. A last frame needs a 3 to 10 s clip, so it is not offered. */
const GEMINI_VIDEO_MODELS: VideoModel[] = [{
  id: "gemini-omni-1.2-flash", name: "Gemini Omni 1.2 Flash",
  durations: seconds(3, 15), resolutions: ["360p", "720p", "1080p", "4k"], aspects: ["16:9", "9:16"], frames: ["first_frame"], audioDefault: true,
  skus: { duration_seconds_360p: 0.023, duration_seconds_720p: 0.07, duration_seconds_1080p: 0.104, duration_seconds_4k: 0.209 },
}];

const geminiAnswerSchema = z.object({
  status: z.string().nullish(),
  steps: z.array(z.object({ content: z.unknown().optional() })).nullish(),
});
const geminiVideoPart = z.object({ type: z.literal("video"), uri: z.string().min(1) });

/** Gemini answers one request with the finished clip (the Interactions API), stored as a file that is fetched once it is ready. */
function geminiVideo(fetchImpl: typeof fetch, pastLimit: SendFetch): VideoProviderEntry {
  const HOST = "generativelanguage.googleapis.com";
  const GEMINI = `https://${HOST}/v1beta`;
  const auth = (key: string) => ({ "x-goog-api-key": key });
  const keyed = keyedFetch(fetchImpl, HOST, auth);
  // Omni documents no background mode (aistudio.google.com/docs/background-execution lists other models), so the order's answer
  // can take longer than the 300 s Node's fetch waits for headers: it waits up to VIDEO_DEADLINE_MS instead.
  const ordered = keyedFetch(pastLimit, HOST, auth);

  return {
    name: "Gemini",
    defaultModel: VIDEO_DEFAULT_MODELS.gemini,
    catalog: async () => GEMINI_VIDEO_MODELS,

    async submit(key, { settings, prompt, frames, references }, signal) {
      if (settings.askedAudio === false) return notSent("Gemini clips always have sound. Leave audio out, or say in the prompt that the clip is silent.");
      if (frames.length && references.length) return notSent("Gemini takes a first frame or reference images, not both in one clip.");
      const images = [...frames.map((frame) => frame.image), ...references];
      const body = JSON.stringify({
        model: settings.model,
        input: [...images.map((image) => ({ type: "image", data: image.bytes.toString("base64"), mime_type: image.mime })), { type: "text", text: prompt }],
        response_format: { type: "video", aspect_ratio: settings.aspect, resolution: settings.resolution, duration: `${settings.seconds}s`, delivery: "uri" },
        ...(images.length ? { generation_config: { video_config: { task: frames.length ? "image_to_video" : "reference_to_video" } } } : {}),
        // A clip is handed over as a file only from a stored interaction.
        store: true,
      });
      return sendOrder("Gemini", settings.model, signal, () => ordered(`${GEMINI}/interactions`, key, signal, { method: "POST", body, timeoutMs: VIDEO_DEADLINE_MS }), (answer) => {
        const parsed = geminiAnswerSchema.safeParse(answer);
        if (!parsed.success) return null;
        const parts = (parsed.data.steps ?? []).flatMap((step) => Array.isArray(step.content) ? step.content : [step.content]);
        const uri = parts.map((part) => geminiVideoPart.safeParse(part).data?.uri).find(Boolean);
        const file = uri && /\/files\/([\w-]{1,200})$/.exec(uri.split("?", 1)[0]!)?.[1];
        return file ? { job: file } : { kind: "failed", error: `Gemini answered without a clip${parsed.data.status ? ` (${oneLine(parsed.data.status, key)})` : ""}. It may still have charged for it`, usd: null };
      });
    },

    async poll(key, job, signal) {
      let response: Response | null;
      try {
        response = await keyed(`${GEMINI}/files/${job}`, key, signal);
      } catch {
        return { state: "running" };
      }
      if (!response) return { state: "lost", error: "The clip's file could not be asked for" };
      const unread = await unreadPoll("Gemini", response);
      if (unread) return unread;
      const file = z.object({ state: z.string() }).safeParse(await response.json().catch(() => null));
      if (!file.success) return { state: "lost", error: `Gemini could not say whether the clip's file is ready (HTTP ${response.status})` };
      if (file.data.state === "ACTIVE") return { state: "completed", url: `${GEMINI}/files/${job}:download?alt=media`, usd: null };
      return file.data.state === "FAILED" ? { state: "ended", error: "Gemini could not prepare the clip's file" } : { state: "running" };
    },

    async download(key, url, file, signal, timeoutMs) {
      try {
        let response = await keyed(url, key, signal, { timeoutMs });
        // Google may hand the bytes over from a storage address: that one hop is followed without the key, on Google's own hosts only.
        const moved = response && response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
        if (response && moved) {
          await response.body?.cancel().catch(() => undefined);
          const next = httpsOn(new URL(moved, url).href, "googleapis.com") ?? httpsOn(new URL(moved, url).href, "googleusercontent.com");
          response = next && await fetchImpl(next, { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) });
        }
        return response ? await saveClip("Gemini", response, file) : "Gemini gave a download address that is not Google's, so the clip was not fetched";
      } catch {
        return "the clip could not be downloaded from Gemini";
      }
    },
  };
}

const XAI_ASPECTS = ["16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3", "21:9", "5:2"];
/** xAI lists no video catalog, so this is https://docs.grok.com/developers/model-capabilities/video/generation and each model's page
 * under https://docs.grok.com/developers/models as read on 2026-12-01: 1 to 15 s, one price a second at every size. */
const xaiModel = (id: string, name: string, usdPerSecond: number, resolutions: string[], frames: FrameType[]): VideoModel =>
  ({ id, name, durations: seconds(1, 15), resolutions, aspects: XAI_ASPECTS, frames, audioDefault: true, skus: { duration_seconds: usdPerSecond } });
const XAI_VIDEO_MODELS = [
  xaiModel("grok-imagine-video-1.5", "Grok Imagine Video 1.5", 0.08, ["480p", "720p", "1080p"], ["first_frame", "last_frame"]),
  xaiModel("grok-imagine-video-1.5-lite", "Grok Imagine Video 1.5 Lite", 0.02, ["480p", "720p", "1080p"], ["first_frame"]),
  xaiModel("grok-imagine-video", "Grok Imagine Video", 0.05, ["480p", "720p"], ["first_frame"]),
];

const xaiPolledSchema = z.object({ status: z.string(), video: z.object({ url: z.string().min(1) }).nullish(), error: z.unknown().optional() });

function xaiVideo(fetchImpl: typeof fetch): VideoProviderEntry {
  const XAI = "https://api.x.ai/v1";
  const keyed = keyedFetch(fetchImpl, "api.x.ai", bearer);

  return {
    name: "xAI",
    defaultModel: VIDEO_DEFAULT_MODELS.xai,
    catalog: async () => XAI_VIDEO_MODELS,

    async submit(key, { settings, prompt, frames, references }, signal) {
      const frame = (type: FrameType) => frames.find((each) => each.type === type)?.image;
      const [first, last] = [frame("first_frame"), frame("last_frame")];
      if ((references.length || last) && (resolutionHeight(settings.resolution) ?? 0) > 720) return notSent("with reference images or a last frame, xAI makes clips up to 720p. Ask for 720p.");
      const body = JSON.stringify({
        model: settings.model, prompt, duration: settings.seconds, aspect_ratio: settings.aspect, resolution: settings.resolution,
        ...(settings.askedAudio !== undefined ? { generate_audio: settings.askedAudio } : {}),
        ...(first ? { image: { url: dataUrl(first) } } : {}),
        ...(last ? { last_frame: { url: dataUrl(last) } } : {}),
        ...(references.length ? { reference_images: references.map((image) => ({ url: dataUrl(image) })) } : {}),
      });
      return sendOrder("xAI", settings.model, signal, () => keyed(`${XAI}/videos/generations`, key, signal, { method: "POST", body }), (answer) => {
        const accepted = z.object({ request_id: z.string().regex(/^[\w-]{1,200}$/) }).safeParse(answer);
        return accepted.success ? { job: accepted.data.request_id } : null;
      });
    },

    async poll(key, job, signal) {
      let response: Response | null;
      try {
        response = await keyed(`${XAI}/videos/${job}`, key, signal);
      } catch {
        return { state: "running" };
      }
      if (!response) return { state: "lost", error: "The job could not be asked for" };
      const unread = await unreadPoll("xAI", response);
      if (unread) return unread;
      const polled = xaiPolledSchema.safeParse(await response.json().catch(() => null));
      if (!polled.success) return { state: "lost", error: `xAI could not say how the job is going (HTTP ${response.status})` };
      const { status, video, error } = polled.data;
      if (status === "done") return video ? { state: "completed", url: video.url, usd: null } : { state: "lost", error: "xAI finished the job without a clip to download" };
      if (status === "failed" || status === "expired") return { state: "ended", error: `The clip ${status}${said(error) ? `: ${oneLine(said(error), key)}` : ""}` };
      return { state: "running" };
    },

    // xAI's clip address is a temporary signed one.
    download: linkDownload(fetchImpl, "xAI", "x.ai"),
  };
}

const MODELGO_TASK_ID = /^[\w-]{1,200}$/;
const modelgoTaskSchema = z.object({
  id: z.string().regex(MODELGO_TASK_ID),
  status: z.string(),
  outputs: z.array(z.object({ url: z.string().min(1) })).nullish(),
  metadata: z.object({ url: z.string().min(1).nullish(), duration: z.number().positive().nullish() }).nullish(),
  billing: z.object({ status: z.string().nullish(), amount: z.union([z.string(), z.number()]).nullish(), currency: z.string().nullish() }).nullish(),
  error: z.unknown().optional(),
});

/** ModelGo's content generation request (https://modelgo.ai/docs/models/video/ark, read 2026-12-02): the prompt and each image
 * as `content` parts, an image's part saying which frame or reference it is. */
function contentGenerationBody({ settings, prompt, frames, references }: VideoOrder): string {
  const image = (bytes: ImageInput, role: string) => ({ type: "image_url", image_url: { url: dataUrl(bytes) }, role });
  return JSON.stringify({
    model: settings.model,
    content: [{ type: "text", text: prompt }, ...frames.map((frame) => image(frame.image, frame.type)), ...references.map((each) => image(each, "reference_image"))],
    resolution: settings.resolution, ratio: settings.aspect, duration: settings.seconds,
    ...(settings.askedAudio !== undefined ? { generate_audio: settings.askedAudio } : {}),
  });
}

/** ModelGo's video APIs (https://modelgo.ai/docs/models/video/unified and /video/openai-compatible, read 2026-12-02). A model the
 * catalog lists on the unified API is ordered there; any other on the content generation task API the unified one fronts. Both
 * tasks are polled at /v1/videos/{id} until they are completed or failed, and a settled task says what it charged. */
function modelgoVideo(fetchImpl: typeof fetch): VideoProviderEntry {
  const keyed = keyedFetch(fetchImpl, MODELGO_HOST, bearer);
  let listed: { key: string; at: number; ids: string[] | null } | null = null;
  const task = (answer: unknown) => {
    const parsed = modelgoTaskSchema.safeParse(answer);
    return parsed.success ? { job: parsed.data.id } : null;
  };
  const taskId = (answer: unknown) => {
    const ids = z.object({ id: z.unknown(), task_id: z.unknown() }).partial().safeParse(answer).data;
    const job = [ids?.id, ids?.task_id].find((each): each is string => typeof each === "string" && MODELGO_TASK_ID.test(each));
    return job ? { job } : null;
  };

  return {
    name: "ModelGo",
    defaultModel: VIDEO_DEFAULT_MODELS.modelgo,

    async catalog(key) {
      if (!key) return null;
      if (!listed || listed.key !== key || Date.now() - listed.at >= (listed.ids ? CATALOG_TTL_MS : CATALOG_FAILED_TTL_MS)) {
        listed = { key, at: Date.now(), ids: await modelgoModels(fetchImpl, key, "video") };
      }
      const listings = listed.ids && await modelgoCatalog(fetchImpl);
      return listed.ids && listings ? listed.ids.flatMap((id) => modelgoVideoApi(listings.get(id)) ? [modelgoVideoModel(id, listings.get(id))] : []) : null;
    },

    async submit(key, order, signal) {
      const model = order.settings.model;
      const explain = (status: number, body: string) => modelgoRefusal(status, body, model, "video");
      const api = modelgoVideoApi((await modelgoCatalog(fetchImpl))?.get(model));
      if (!api) return notSent(modelgoNotOffered(model, "video"));
      // Only the unified API documents an Idempotency-Key, so a lost content generation create is never looked for or sent again.
      if (api === "content_generation") {
        const body = contentGenerationBody(order);
        return sendOrder("ModelGo", model, signal, () => keyed(`${MODELGO_API}/content_generation/tasks`, key, signal, { method: "POST", body }), taskId, explain);
      }
      // One key per order: ModelGo makes one task per key, and a create that may have been lost is found again by it.
      const idempotencyKey = `omb-${randomUUID()}`;
      const sent = await sendOrder("ModelGo", model, signal,
        () => keyed(`${MODELGO_API}/modelgo/videos`, key, signal, { method: "POST", body: unifiedVideoBody(order), headers: { "idempotency-key": idempotencyKey } }),
        task, explain);
      if (!("kind" in sent) || sent.kind !== "may-bill" || signal.aborted) return sent;
      // The create timed out or failed on ModelGo's side: one lookup by its key says whether a task exists. It is never sent again.
      try {
        const found = await keyed(`${MODELGO_API}/modelgo/videos?idempotency_key=${idempotencyKey}`, key, signal);
        if (!found) return sent;
        if (found.ok) return task(await found.json().catch(() => null)) ?? sent;
        // No task yet is not proof of none: a slow create can still make one, so the clip stays counted and no other model is asked.
        await found.body?.cancel().catch(() => undefined);
        return sent;
      } catch {
        return sent;
      }
    },

    async poll(key, job, signal) {
      let response: Response | null;
      try {
        response = await keyed(`${MODELGO_API}/videos/${job}`, key, signal);
      } catch {
        return { state: "running" };
      }
      if (!response) return { state: "lost", error: "The task could not be asked for" };
      const unread = await unreadPoll("ModelGo", response);
      if (unread) return unread;
      const polled = modelgoTaskSchema.safeParse(await response.json().catch(() => null));
      if (!polled.success) return { state: "lost", error: `ModelGo could not say how the task is going (HTTP ${response.status})` };
      const { status, outputs, metadata, billing, error } = polled.data;
      const amount = String(billing?.amount ?? "");
      const charged = billing?.status === "settled" && billing.currency?.toUpperCase() === "USD" && /^\d+(?:\.\d+)?$/.test(amount) ? Number(amount) : null;
      if (status === "completed") {
        const url = outputs?.[0]?.url ?? metadata?.url;
        return url ? { state: "completed", url, usd: charged, ...(metadata?.duration ? { seconds: metadata.duration } : {}) } : { state: "lost", error: "ModelGo finished the task without a clip to download" };
      }
      if (status === "failed") {
        const code = typeof (error as { code?: unknown } | undefined)?.code === "string" ? (error as { code: string }).code : "";
        const why = [code, said(error)].filter(Boolean).join(": ");
        return { state: "ended", error: `The clip failed${why ? `: ${oneLine(why, key)}` : ""}`, ...(billing?.status === "not_charged" ? { usd: 0 } : {}) };
      }
      return { state: "running" };
    },

    // ModelGo's output link needs no key: the link itself is the credential (the docs' "Download").
    download: linkDownload(fetchImpl, "ModelGo", MODELGO_HOST),
  };
}

/** Every video provider by id. One entry owns its catalog, price, submit, poll and download, so a provider is added here and nowhere else. */
export type VideoProviders = Record<VideoProvider, VideoProviderEntry>;

/** `pastLimit` sends what may wait past Node fetch's 300 s; a test's `fetchImpl` stands in for it unless one is given. */
export function createVideoProviders(fetchImpl?: typeof fetch, pastLimit: SendFetch = fetchImpl ?? fetchPastLimit): VideoProviders {
  const send = fetchImpl ?? fetch;
  return { openrouter: openrouterVideo(send), gemini: geminiVideo(send, pastLimit), xai: xaiVideo(send), modelgo: modelgoVideo(send) };
}

/** The connection whose key each provider's clips are made and paid with. */
const VIDEO_CONNECTIONS: Record<VideoProvider, MediaConnection> = { openrouter: "openrouter", gemini: "gemini", xai: "xai", modelgo: "modelgo" };

export function videoKey(cfg: VideoCredentials, provider: VideoProvider): string {
  return connectionKey(cfg, VIDEO_CONNECTIONS[provider]);
}

/** The person's choice; when they never made one, the first provider with a key, in VIDEO_PROVIDERS' order. */
export function videoProvider(cfg: VideoCredentials): VideoProvider {
  // A model saved without a provider was picked when OpenRouter was the only one.
  const unchosen = cfg.videoGen?.model?.trim() ? "openrouter" : VIDEO_PROVIDERS.find((provider) => videoKey(cfg, provider));
  return cfg.videoGen?.provider ?? unchosen ?? "openrouter";
}

export function videoModelId(cfg: VideoCredentials, providers: VideoProviders): string {
  return cfg.videoGen?.model?.trim() || providers[videoProvider(cfg)].defaultModel;
}

/** The model a clip is made with: the one `chosen` (asked for, or picked in Settings); with none, the provider's default, or its first
 * priced model when the key does not list the default. undefined when the chosen one is not listed. */
export function videoModelFor(catalog: readonly VideoModel[], entry: VideoProviderEntry, chosen: string | undefined): VideoModel | undefined {
  const listed = catalog.find((each) => each.id === (chosen || entry.defaultModel));
  return listed ?? (chosen ? undefined : catalog.find((each) => typeof planVideo(each, { frames: [], references: 0 }) !== "string"));
}

/** The person chose a video provider or model in Settings; otherwise Settings show Automatic and the media router picks. */
export const videoChosenInSettings = (cfg: VideoCredentials): boolean => Boolean(cfg.videoGen?.provider || cfg.videoGen?.model?.trim());

export function videoGenerationReady(cfg: VideoCredentials): boolean {
  return Boolean(videoKey(cfg, videoProvider(cfg)));
}

export interface VideoClock {
  now: () => number;
  /** Resolves after `ms`, or at once when `signal` aborts. */
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
}

const realClock: VideoClock = {
  now: Date.now,
  sleep: (ms, signal) => new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  }),
};

/** Sends one order and follows its job until the clip is in `file` or the job is over. Never sends an order twice. */
export async function makeVideo(entry: VideoProviderEntry, key: string, order: VideoOrder, file: string, signal: AbortSignal, clock: VideoClock = realClock): Promise<VideoOutcome> {
  const started = clock.now();
  const submitted = await entry.submit(key, order, signal);
  if ("kind" in submitted) return submitted;
  const charged = "It may still finish and be charged. Do not make it again without asking the person";
  for (;;) {
    const waited = clock.now() - started;
    if (signal.aborted) return { kind: "may-bill", error: `The call was stopped while ${entry.name} was making the clip. ${charged}.` };
    if (waited >= VIDEO_DEADLINE_MS) return { kind: "may-bill", error: `${entry.name} had not finished the clip after ${VIDEO_DEADLINE_MS / 60_000} minutes. ${charged}.` };
    const polled = await entry.poll(key, submitted.job, signal);
    if (polled.state === "running") {
      await clock.sleep(polled.retryAfterMs ?? (waited < 60_000 ? 10_000 : 20_000), signal);
      continue;
    }
    if (polled.state === "lost") return { kind: "may-bill", error: `${polled.error}. ${charged}.` };
    if (polled.state === "ended") return { kind: "failed", error: `${polled.error}. ${entry.name} usually does not charge for a clip that was not made.`, usd: polled.usd ?? null };
    // A finished clip can take a moment to be served; fetching it again is free, unlike sending the order again.
    for (let attempt = 1; ; attempt += 1) {
      const left = VIDEO_TOTAL_MS - (clock.now() - started);
      const saved = await entry.download(key, polled.url, file, signal, Math.max(left, REQUEST_TIMEOUT_MS));
      if (typeof saved !== "string") return { kind: "made", mime: saved.mime, usd: polled.usd, ...(polled.seconds ? { seconds: polled.seconds } : {}) };
      await rm(file, { force: true });
      if (attempt < 3 && left > 0 && !signal.aborted) { await clock.sleep(5_000, signal); continue; }
      return { kind: "failed", error: `${entry.name} made the clip and charged for it, but ${saved}.`, usd: polled.usd };
    }
  }
}
