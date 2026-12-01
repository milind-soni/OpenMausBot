import { open, rm } from "node:fs/promises";
import { z } from "zod";

import { VIDEO_DEFAULT_MODELS, type VideoGenerationConfig, type VideoProvider } from "../shared/video-generation.ts";
import type { ImageInput } from "./image-generation.ts";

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

export interface VideoCredentials {
  videoGen?: VideoGenerationConfig;
  openrouter?: { key?: string };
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
      const amount = Number(value);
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
  /** The clip is in the file. `usd` is the provider's own charge, null when it did not say. */
  | { kind: "made"; mime: "video/mp4" | "video/webm"; usd: number | null }
  /** The provider turned the request down before any job started. */
  | { kind: "refused"; status: number; error: string }
  /** A job ran and ended without a clip in the file. */
  | { kind: "failed"; error: string; usd: number | null }
  /** Nobody knows how the job ended: a paid one may exist, so it is never sent again. */
  | { kind: "may-bill"; error: string };

type Submitted = { job: string } | Extract<VideoOutcome, { kind: "refused" | "may-bill" }>;
type Polled =
  | { state: "running"; retryAfterMs?: number }
  | { state: "completed"; url: string; usd: number | null }
  | { state: "ended"; error: string }
  | { state: "lost"; error: string };

export interface VideoProviderEntry {
  name: string;
  missing: string;
  defaultModel: string;
  key(cfg: VideoCredentials): string;
  /** The live catalog, kept for an hour; null when it could not be loaded. */
  catalog(): Promise<VideoModel[] | null>;
  submit(key: string, order: VideoOrder, signal: AbortSignal): Promise<Submitted>;
  poll(key: string, job: string, signal: AbortSignal): Promise<Polled>;
  /** Writes the clip to `file`; a sentence when it could not. */
  download(key: string, url: string, file: string, signal: AbortSignal, timeoutMs: number): Promise<{ mime: "video/mp4" | "video/webm" } | string>;
}

/** Security: the only hosts the OpenRouter key is ever sent to, over TLS only. */
export function openrouterKeyedUrl(raw: string): URL | null {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || url.username || url.password) return null;
  return host === "openrouter.ai" || host.endsWith(".openrouter.ai") ? url : null;
}

const oneLine = (text: string, key: string) => text.replaceAll(key, "[key]").replace(/\s+/g, " ").trim().slice(0, ERROR_MAX_CHARS);
const dataUrl = (image: ImageInput) => ({ url: `data:${image.mime};base64,${image.bytes.toString("base64")}` });

const submittedSchema = z.object({ polling_url: z.string().min(1) });
const polledSchema = z.object({
  status: z.string(),
  unsigned_urls: z.array(z.string()).nullish(),
  usage: z.object({ cost: z.number().nullish() }).nullish(),
  error: z.unknown().optional(),
});

const SUBMIT_REFUSALS: Record<number, string> = {
  401: "OpenRouter refused the key",
  402: "the OpenRouter balance or key limit does not cover this clip",
  429: "OpenRouter is rate limiting this key",
};

function openrouterVideo(fetchImpl: typeof fetch): VideoProviderEntry {
  const OPENROUTER = "https://openrouter.ai/api/v1";
  let cached: { at: number; models: VideoModel[] | null } | null = null;

  /** Security: every request that carries the key goes through here. A redirect is never followed, so the key is not replayed to another host. */
  const keyed = async (raw: string, key: string, signal: AbortSignal, init: { method?: string; body?: string; timeoutMs?: number } = {}): Promise<Response | null> => {
    const url = openrouterKeyedUrl(raw);
    if (!url) return null;
    return fetchImpl(url, {
      method: init.method,
      body: init.body,
      headers: { authorization: `Bearer ${key}`, ...(init.body ? { "content-type": "application/json" } : {}) },
      redirect: "manual",
      signal: AbortSignal.any([signal, AbortSignal.timeout(init.timeoutMs ?? REQUEST_TIMEOUT_MS)]),
    });
  };

  return {
    name: "OpenRouter",
    missing: "Add an OpenRouter API key first",
    defaultModel: VIDEO_DEFAULT_MODELS.openrouter,
    key: (cfg) => cfg.openrouter?.key?.trim() ?? "",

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

    async submit(key, { settings, prompt, frames, references }, signal) {
      const body = JSON.stringify({
        model: settings.model, prompt, duration: settings.seconds, resolution: settings.resolution, aspect_ratio: settings.aspect,
        ...(settings.askedAudio !== undefined ? { generate_audio: settings.askedAudio } : {}),
        ...(frames.length ? { frame_images: frames.map((frame) => ({ type: "image_url", image_url: dataUrl(frame.image), frame_type: frame.type })) } : {}),
        ...(references.length ? { input_references: references.map((image) => ({ type: "image_url", image_url: dataUrl(image) })) } : {}),
      });
      // OpenRouter: a 4xx from submit is not billed; a 5xx, or no answer at all, can leave a paid job running.
      const unknown = (what: string): Submitted => ({ kind: "may-bill", error: `OpenRouter ${what} when the clip was sent (model ${settings.model}), so a job may have started` });
      let response: Response | null;
      try {
        response = await keyed(`${OPENROUTER}/videos`, key, signal, { method: "POST", body });
      } catch {
        return unknown(signal.aborted ? "was not heard from before the call was stopped" : "did not answer");
      }
      if (!response) return { kind: "refused", status: 500, error: "The clip was not sent." };
      if (response.status >= 400 && response.status < 500) {
        await response.body?.cancel().catch(() => undefined);
        const why = SUBMIT_REFUSALS[response.status] ?? "OpenRouter turned the request down";
        return { kind: "refused", status: response.status === 401 ? 401 : 502, error: `No clip was made and nothing was charged: ${why} (HTTP ${response.status}, model ${settings.model}).` };
      }
      const accepted = response.ok ? submittedSchema.safeParse(await response.json().catch(() => null)) : null;
      if (!accepted?.success) {
        await response.body?.cancel().catch(() => undefined);
        return unknown(response.ok ? "gave an answer that could not be read" : `answered HTTP ${response.status}`);
      }
      return { job: accepted.data.polling_url };
    },

    async poll(key, job, signal) {
      let response: Response | null;
      try {
        response = await keyed(job, key, signal);
      } catch {
        return { state: "running" };
      }
      if (!response) return { state: "lost", error: "OpenRouter gave a status address that is not on openrouter.ai, so the job was not followed" };
      if (response.status === 429 || response.status >= 500) {
        await response.body?.cancel().catch(() => undefined);
        const seconds = Number(response.headers.get("retry-after"));
        return { state: "running", ...(response.status === 429 && seconds > 0 ? { retryAfterMs: Math.min(seconds * 1000, RETRY_AFTER_MAX_MS) } : {}) };
      }
      const polled = response.ok ? polledSchema.safeParse(await response.json().catch(() => null)) : null;
      if (!polled?.success) {
        await response.body?.cancel().catch(() => undefined);
        return { state: "lost", error: `OpenRouter could not say how the job is going (HTTP ${response.status})` };
      }
      const { status, unsigned_urls: urls, usage, error } = polled.data;
      if (status === "completed") {
        return urls?.[0] ? { state: "completed", url: urls[0], usd: usage?.cost ?? null } : { state: "lost", error: "OpenRouter finished the job without a clip to download" };
      }
      if (status === "failed" || status === "cancelled" || status === "expired") {
        const said = typeof error === "string" ? error : typeof (error as { message?: unknown } | null)?.message === "string" ? (error as { message: string }).message : "";
        return { state: "ended", error: `The clip ${status}${said ? `: ${oneLine(said, key)}` : ""}` };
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
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        return `the clip could not be downloaded from OpenRouter (HTTP ${response.status})`;
      }
      const handle = await open(file, "wx", 0o600);
      let bytes = 0;
      try {
        for await (const chunk of response.body) {
          bytes += chunk.byteLength;
          if (bytes > VIDEO_MAX_BYTES) return `the clip is over ${VIDEO_MAX_BYTES / 1024 / 1024} MB, so it was not saved`;
          await handle.write(chunk);
        }
      } catch {
        return "the clip stopped arriving while it was downloaded from OpenRouter";
      } finally {
        await handle.close();
      }
      if (!bytes) return "OpenRouter sent an empty clip";
      return { mime: response.headers.get("content-type")?.toLowerCase().includes("webm") ? "video/webm" : "video/mp4" };
    },
  };
}

/** Every video provider by id. One entry owns its catalog, price, submit, poll and download, so a provider is added here and nowhere else. */
export type VideoProviders = Record<VideoProvider, VideoProviderEntry>;

export function createVideoProviders(fetchImpl: typeof fetch = fetch): VideoProviders {
  return { openrouter: openrouterVideo(fetchImpl) };
}

export function videoProvider(cfg: VideoCredentials): VideoProvider {
  return cfg.videoGen?.provider ?? "openrouter";
}

export function videoGenerationReady(cfg: VideoCredentials, providers: VideoProviders): boolean {
  return Boolean(providers[videoProvider(cfg)].key(cfg));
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
    if (polled.state === "ended") return { kind: "failed", error: `${polled.error}. ${entry.name} usually does not charge for a clip that was not made.`, usd: null };
    // A finished clip can take a moment to be served; fetching it again is free, unlike sending the order again.
    for (let attempt = 1; ; attempt += 1) {
      const left = VIDEO_TOTAL_MS - (clock.now() - started);
      const saved = await entry.download(key, polled.url, file, signal, Math.max(left, REQUEST_TIMEOUT_MS));
      if (typeof saved !== "string") return { kind: "made", mime: saved.mime, usd: polled.usd };
      await rm(file, { force: true });
      if (attempt < 3 && left > 0 && !signal.aborted) { await clock.sleep(5_000, signal); continue; }
      return { kind: "failed", error: `${entry.name} made the clip and charged for it, but ${saved}.`, usd: polled.usd };
    }
  }
}
