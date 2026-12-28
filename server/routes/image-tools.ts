import { realpath, stat } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { dirname, extname } from "node:path";
import { z } from "zod";

import { IMAGE_DEFAULT_MODELS, IMAGE_MAX_PER_TURN_DEFAULT, IMAGE_PROVIDERS } from "../../shared/image-generation.ts";
import type { MediaCardAsk } from "../../shared/media-card.ts";
import { IMAGE_MAX_REFERENCES, IMAGE_PROMPT_MAX_CHARS } from "../drivers/agents-image-tools.ts";
import {
  generateImage, generateImageWith, imageChosenInSettings, imageGenerationReady, imageProviderKey, imageProviderName, imageSlots, markupProblem, pngInfo, shouldUseFallback,
  type GeneratedImage, type GeneratedSlotImage, type ImageCredentials, type ImageInput, type ImageRequest, type ImageSlot,
} from "../image-generation.ts";
import { ROUTE_TRIES, type MediaRouter } from "../media-router.ts";
import { IMAGE_MAX_BYTES } from "../attachments.ts";
import { placeFile, saveTarget } from "../bot-file-save.ts";
import { botFileSource, canonicalRoots, containedBy, PageBundleError, readContained, type BotFolders } from "../pages/bundle.ts";
import type { MediaCards, MediaCardSpeaker, OpenMediaCard } from "../host/media-cards.ts";
import type { json } from "../harness/http.ts";
import { PASS } from "./table.ts";

export const IMAGE_MESSAGES = {
  notSetUp: "No image key is connected, so nothing was made. If your instructions give you your own image tool, make the picture with it instead: it needs no key. Otherwise ask the person for one with request_credential (a secure card, never in chat): geminiTtsKey (Gemini: images, clips and voice) or openrouterApiKey (images and clips); openaiApiKey, xaiApiKey or modelgoApiKey also work. In reason, say where to get it (aistudio.google.com/apikey, openrouter.ai/keys). Then call this tool again.",
  noTurn: "This turn has not started yet or already ended, so the image could not be shown.",
  notSaved: "The image could not be saved on this computer. Try again shortly.",
  notPerson: "Images are made only for a person's own message in a chat. This turn was started another way (a routine, a webhook, an app, a guest or a room goal's coordinator), so no image was made. Tell the person they can ask for the image in a chat.",
} as const;

/** What a card says to the person when its image was not made. */
const IMAGE_FAILURES = {
  turnEnded: "The reply ended before the image was ready.",
  stopped: "It was stopped before the image was ready.",
  unsaved: "The image could not be saved on this computer.",
} as const;

/** A tool's error as a card shows it: on one line, cut where a card runs out of room. */
export function cardReason(error: string): string {
  return error.replace(/\s+/g, " ").trim().slice(0, 240);
}

const saveAs = z.string().trim().min(1).max(1000).optional();
const ASPECT = z.string().trim().max(10).regex(/^\d{1,2}(?:\.\d{1,2})?:\d{1,2}(?:\.\d{1,2})?$/, "a shape such as 1:1 or 3:4");
const RESOLUTION = z.string().trim().max(10).regex(/^[A-Za-z0-9.]+$/, "a size tier such as 1K or 4K");
const PARAMS = z.object({ seed: z.number().int().safe().optional(), quality: z.enum(["auto", "low", "medium", "high"]).optional() }).strict().optional();
const requestSchema = z.object({
  prompt: z.string().trim().min(1).max(IMAGE_PROMPT_MAX_CHARS),
  aspect: ASPECT.optional(),
  resolution: RESOLUTION.optional(),
  output_format: z.enum(["png", "jpeg", "webp"]).optional(),
  provider: z.enum(IMAGE_PROVIDERS).optional(),
  format: z.literal("gif").optional(),
  frames: z.number().int().min(2).max(16).optional(),
  frameDurationMs: z.number().int().min(20).max(2000).optional(),
  references: z.array(z.string().trim().min(1).max(1000)).min(1).max(IMAGE_MAX_REFERENCES).optional(),
  params: PARAMS,
  save_as: saveAs,
});

const editSchema = z.object({
  prompt: z.string().trim().min(1).max(IMAGE_PROMPT_MAX_CHARS),
  image: z.string().trim().min(1).max(1000),
  markup: z.string().trim().min(1).max(1000).optional(),
  aspect: ASPECT.optional(),
  resolution: RESOLUTION.optional(),
  output_format: z.enum(["png", "jpeg", "webp"]).optional(),
  provider: z.enum(IMAGE_PROVIDERS).optional(),
  params: PARAMS,
  save_as: saveAs,
});

const SAVED_IMAGE_EXTENSIONS: Record<GeneratedImage["mime"], string> = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif" };
const EDIT_IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };

/** The stored image at `file` when it was attached in this conversation, else null. */
export type AttachedImage = (file: string) => string | null;

/** A PNG, JPEG or WebP in the bot's own folders, or one attached in this conversation when `attached` is given, or a
 * sentence saying what is wrong with the path. */
export async function readEditImage(file: string, folders: BotFolders, attached?: AttachedImage): Promise<ImageInput | string> {
  let target: string, root: string | undefined;
  try {
    target = await botFileSource(file, folders);
    const { roots, vmWorkspace } = await folders();
    root = (await canonicalRoots(vmWorkspace ? [vmWorkspace, ...roots] : roots)).find((each) => containedBy(each, target));
  } catch (error) {
    if (!(error instanceof PageBundleError)) throw error;
    if (error.status !== 403) return `Nothing was found at ${file.slice(0, 200)}.`;
    const sent = attached?.(file);
    if (!sent) return attached ? "Only files in your working folder, or images attached in this conversation, can be read." : "Only files in your working folder can be read. Save it there first.";
    target = await realpath(sent).catch(() => sent);
    root = dirname(target);
  }
  const mime = EDIT_IMAGE_TYPES[extname(target).toLowerCase()];
  if (!mime) return `${file.slice(0, 200)} is not a PNG, JPEG or WebP image.`;
  const info = await stat(target);
  if (!info.isFile()) return "An image must be a file, not a folder.";
  const tooBig = `${file.slice(0, 200)} is over ${IMAGE_MAX_BYTES / 1024 / 1024} MB. Make it smaller first.`;
  if (info.size > IMAGE_MAX_BYTES) return tooBig;
  // Security: read only the file opened inside its folder, so a link swapped in after the check cannot hand over another.
  const bytes = root ? await readContained(target, root) : null;
  if (!bytes) return `${file.slice(0, 200)} moved while it was being read. Try again.`;
  return bytes.length > IMAGE_MAX_BYTES ? tooBig : { bytes, mime };
}

export interface ImageTurn {
  key: string;
  /** Images the turn already shows. */
  shown: () => number;
  card: (ask: MediaCardAsk) => OpenMediaCard;
  /** Keeps a made image where the chat can draw it; null when the turn ended while it was being made. */
  keep: (image: GeneratedImage) => { path: string; mime: string } | null;
}

export interface ImageToolDeps {
  cfg: ImageCredentials;
  /** A person's own line started this turn's work, from the harness's records (server/peer-provenance.ts, and a room
   * run's request line): never a routine, a webhook, an app, a guest or a goal's coordinator, whose images never land. */
  personTurn: boolean;
  fetchImpl?: typeof fetch;
  /** Where `save_as` may write, and references may be read. */
  folders: BotFolders;
  /** References may also be images attached in this conversation. */
  attached: AttachedImage;
  turn: ImageTurn | null;
  /** Images still being made, per turn key: they count toward the limit before they are attached. */
  inFlight: Map<string, number>;
  signal?: AbortSignal;
  /** Picks the model when neither the bot named a provider the person set up in Settings nor the person chose one there. */
  router?: Pick<MediaRouter, "images">;
}

type Outcome = { status: number; body: { text: string } | { error: string } };

/** The first routed model that makes the image; the next is tried only when one refused before any work, as a backup is. */
async function generateRouted(cfg: ImageCredentials, routed: readonly ImageSlot[], request: ImageRequest, fetchImpl?: typeof fetch, signal?: AbortSignal): Promise<GeneratedSlotImage> {
  const tries = routed.slice(0, ROUTE_TRIES);
  for (const [index, slot] of tries.entries()) {
    try {
      return { ...await generateImageWith(cfg, slot, request, fetchImpl, undefined, signal), ...slot, usedFallback: false };
    } catch (error) {
      if (index === tries.length - 1 || !shouldUseFallback(error)) throw error;
    }
  }
  throw new Error("no routed image model");
}

export async function generateImageForTurn(raw: unknown, deps: ImageToolDeps, edit?: { image: ImageInput; markup?: ImageInput }): Promise<Outcome> {
  const parsed = requestSchema.safeParse(raw);
  if (!parsed.success) {
    return { status: 400, body: { error: `generate_image takes a prompt (1 to ${IMAGE_PROMPT_MAX_CHARS} characters), an optional aspect (such as 1:1, 16:9 or 3:4), an optional resolution (such as 1K or 4K) and output_format (png, jpeg or webp) where the model offers them, an optional provider, up to ${IMAGE_MAX_REFERENCES} reference image paths and an optional save_as path.` } };
  }
  const { prompt, aspect, resolution, output_format: outputFormat, provider, format, frames, frameDurationMs, references: referencePaths, params, save_as: saveAs } = parsed.data;
  if (!deps.personTurn) return { status: 403, body: { error: IMAGE_MESSAGES.notPerson } };
  const { turn } = deps;
  if (!turn) return { status: 409, body: { error: IMAGE_MESSAGES.noTurn } };
  const limit = deps.cfg.imageGen?.maxPerTurn ?? IMAGE_MAX_PER_TURN_DEFAULT;
  // A saved image is a working file, not part of the reply: only the day's cap counts it.
  if (!saveAs && turn.shown() + (deps.inFlight.get(turn.key) ?? 0) >= limit) {
    return { status: 429, body: { error: `This turn already has ${limit} images, the most the person allows per reply. Send what you have.` } };
  }

  const { primary, fallback } = imageSlots(deps.cfg);
  // The person's Settings pick makes every image. A call cannot show whether the person named the provider, so one named
  // in it only steers Automatic.
  const chosen = imageChosenInSettings(deps.cfg);
  const named = chosen ? undefined : provider;
  let routed = deps.router && !chosen
    ? await deps.router.images(deps.cfg, { prompt, references: (referencePaths?.length ?? 0) + (edit && !edit.markup ? 1 : 0), editOrGif: Boolean(edit?.markup || format), ...(named && { provider: named }) })
    : [];
  if (named && deps.router && !routed.length) {
    if (!imageProviderKey(deps.cfg, named)) return { status: 409, body: { error: `${imageProviderName(named)} is not connected on this computer, so no image was made. Leave provider out to use what is connected.` } };
    // Connected but none of its models makes this (a GIF, a markup edit): its default says why.
    routed = [{ provider: named, model: IMAGE_DEFAULT_MODELS[named] }];
  }
  let slot: "primary" | "fallback" | undefined;
  if (named && !routed.length) {
    const base = primary.provider === named;
    const backup = fallback?.provider === named;
    if (!base && !backup) {
      const set = `the base is ${imageProviderName(primary.provider)}${fallback ? ` and the backup is ${imageProviderName(fallback.provider)}` : " and there is no backup"}`;
      return { status: 400, body: { error: `${imageProviderName(named)} is not one of the person's image providers: ${set}. Use one of those, or ask the person to change it in Settings.` } };
    }
    if (!(base && backup)) slot = base ? "primary" : "fallback";
  } else if (!routed.length && !imageGenerationReady(deps.cfg)) {
    return { status: 409, body: { error: IMAGE_MESSAGES.notSetUp } };
  }

  const target = saveAs ? await saveTarget(saveAs, deps.folders, [...Object.values(SAVED_IMAGE_EXTENSIONS), ".jpeg"]) : null;
  if (typeof target === "string") return { status: 400, body: { error: target } };
  const references: ImageInput[] = [];
  for (const file of referencePaths ?? []) {
    const image = await readEditImage(file, deps.folders, deps.attached);
    if (typeof image === "string") return { status: 400, body: { error: image } };
    references.push(image);
  }
  if (!target) deps.inFlight.set(turn.key, (deps.inFlight.get(turn.key) ?? 0) + 1);
  const card = turn.card({ tool: edit ? "edit_image" : "generate_image", prompt, ...(aspect && { aspect }), ...(saveAs && { savedAs: saveAs }) });
  try {
    const request: ImageRequest = { prompt, aspect, resolution, outputFormat, ...(format && { gif: { frames, frameDurationMs } }), ...(edit && { edit }), ...(params && { params }), references };
    const image = routed.length
      ? await generateRouted(deps.cfg, routed, request, deps.fetchImpl, deps.signal)
      : await generateImage(deps.cfg, request, { slot, fetchImpl: deps.fetchImpl, signal: deps.signal });
    const file = turn.keep({ bytes: image.bytes, mime: image.mime });
    if (!target && !file) {
      card.failed(IMAGE_FAILURES.turnEnded);
      return { status: 409, body: { error: IMAGE_MESSAGES.noTurn } };
    }
    const size = pngInfo(image.bytes);
    const details = { model: image.model, ...(size && { width: size.width, height: size.height }) };
    const stored = file ? { kind: "image" as const, ...file } : undefined;
    const backup = image.usedFallback ? `, the person's backup image provider${image.baseError ? `, because the base failed: ${image.baseError}` : ""}` : "";
    const by = `${imageProviderName(image.provider)} (${image.model})${backup}`;
    if (target) {
      const saved = await placeFile(target, SAVED_IMAGE_EXTENSIONS[image.mime], image.bytes);
      card.done({ ...details, savedAs: saved }, stored);
      return { status: 201, body: { text: `Saved ${saved}, made by ${by}. It is a working file: the person sees a small picture of it in the chat. Show it at full size with attach_file when it is the result they asked for.` } };
    }
    card.done(details, stored);
    return { status: 201, body: { text: `Image made by ${by}. The person sees it in the chat now, so do not attach, link or describe it again.` } };
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status;
    const known = typeof status === "number" && error instanceof Error;
    card.failed(deps.signal?.aborted ? IMAGE_FAILURES.stopped : known ? cardReason(error.message) : IMAGE_FAILURES.unsaved);
    if (!known) console.warn("[image] unexpected failure after the image was requested:", error);
    if (!known) return { status: 500, body: { error: IMAGE_MESSAGES.notSaved } };
    return { status, body: { error: error.message } };
  } finally {
    if (!target) {
      const left = (deps.inFlight.get(turn.key) ?? 1) - 1;
      if (left > 0) deps.inFlight.set(turn.key, left); else deps.inFlight.delete(turn.key);
    }
  }
}

export interface ImageRouteContext {
  method: string;
  path: string;
  res: ServerResponse;
  json: typeof json;
  readBody: () => Promise<unknown>;
  threadId: string;
  requireActive: () => void;
  personTurn: boolean;
  folders: BotFolders;
  /** In a room, the bot whose turn this is: its lines carry it. */
  speaker?: MediaCardSpeaker;
}

export interface ImageTurnStore {
  liveTurn: (threadId: string) => string | undefined;
  key: (threadId: string, turnId: string) => string;
  /** Images the turn already has: the ones its cards show and the ones parked for its reply. */
  images: (threadId: string, turnId: string) => number;
  card: MediaCards["open"];
  keep: (image: GeneratedImage) => { path: string; mime: string };
}

export function imageTurn(store: ImageTurnStore, threadId: string, requireActive: () => void, from?: MediaCardSpeaker): ImageTurn | null {
  requireActive();
  const turnId = store.liveTurn(threadId);
  if (!turnId) return null;
  const key = store.key(threadId, turnId);
  return {
    key,
    shown: () => store.images(threadId, turnId),
    card: (ask) => store.card({ threadId, turnId, from }, ask),
    keep: (image) => {
      requireActive();
      return store.liveTurn(threadId) === turnId ? store.keep(image) : null;
    },
  };
}

export function createImageToolRoutes(deps: ImageTurnStore & {
  config: () => ImageCredentials; fetchImpl?: typeof fetch;
  /** The stored image at `file` when it was attached in this thread, else null. */
  conversationImage: (threadId: string, file: string) => string | null;
  router?: ImageToolDeps["router"];
}) {
  const inFlight = new Map<string, number>();
  return {
    async internal(ctx: ImageRouteContext): Promise<typeof PASS | void> {
      const editing = ctx.path === "/api/internal/images/edit";
      if (ctx.method !== "POST" || (!editing && ctx.path !== "/api/internal/images/generate")) return PASS;
      const turn = imageTurn(deps, ctx.threadId, ctx.requireActive, ctx.speaker);
      const attached: AttachedImage = (file) => deps.conversationImage(ctx.threadId, file);
      const call = new AbortController();
      ctx.res.once("close", () => { if (!ctx.res.writableEnded) call.abort(); });
      const body = await ctx.readBody();
      let edit: { image: ImageInput; markup?: ImageInput } | undefined;
      let request = body;
      if (editing) {
        const parsed = editSchema.safeParse(body);
        if (!parsed.success) return ctx.json(ctx.res, 400, { error: "edit_image takes a prompt, the path of the image to change and, optionally, the path of a transparent PNG of marks drawn over it, aspect, resolution, output_format, provider, params and a save_as path." });
        request = {
          prompt: parsed.data.prompt,
          ...(parsed.data.aspect && { aspect: parsed.data.aspect }),
          ...(parsed.data.resolution && { resolution: parsed.data.resolution }),
          ...(parsed.data.output_format && { output_format: parsed.data.output_format }),
          ...(parsed.data.provider && { provider: parsed.data.provider }),
          ...(parsed.data.params && { params: parsed.data.params }),
          save_as: parsed.data.save_as,
        };
        const image = await readEditImage(parsed.data.image, ctx.folders, attached);
        const markup = parsed.data.markup ? await readEditImage(parsed.data.markup, ctx.folders, attached) : undefined;
        const problem = typeof image === "string" ? image : typeof markup === "string" ? markup : markup && markupProblem(image, markup);
        if (problem) return ctx.json(ctx.res, 400, { error: problem });
        edit = { image: image as ImageInput, ...(markup && { markup: markup as ImageInput }) };
      }
      const outcome = await generateImageForTurn(request, { cfg: deps.config(), personTurn: ctx.personTurn, fetchImpl: deps.fetchImpl, folders: ctx.folders, attached, turn, inFlight, signal: call.signal, router: deps.router }, edit);
      ctx.json(ctx.res, outcome.status, outcome.body);
    },
  };
}
