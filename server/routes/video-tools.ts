import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { z } from "zod";

import type { MediaCardAsk, MediaCardFile } from "../../shared/media-card.ts";
import { VIDEO_DAILY_USD_DEFAULT, VIDEO_MAX_PER_TURN_DEFAULT } from "../../shared/video-generation.ts";
import { placeFile, saveTarget } from "../bot-file-save.ts";
import { VIDEO_PROMPT_MAX_CHARS, VIDEO_REFERENCES_MAX } from "../drivers/agents-video-tools.ts";
import type { json } from "../harness/http.ts";
import type { MediaCards, MediaCardSpeaker, OpenMediaCard } from "../host/media-cards.ts";
import type { ImageInput } from "../image-generation.ts";
import type { BotFolders } from "../pages/bundle.ts";
import { createVideoDailyCap, type VideoDailyCap } from "../video-daily-cap.ts";
import {
  makeVideo, planVideo, usdText, videoChosenInSettings, videoKey, videoModelFor, videoProvider, videoSettingsText,
  type VideoAsk, type VideoClock, type VideoCredentials, type VideoProviderEntry, type VideoProviders, type VideoSettings,
} from "../video-generation.ts";
import { ROUTE_TRIES, type MediaRouter } from "../media-router.ts";
import { cardReason, readEditImage, type AttachedImage } from "./image-tools.ts";
import { PASS } from "./table.ts";

export const VIDEO_MESSAGES = {
  notSetUp: "No video key is connected, so nothing was made. Ask the person for one with request_credential (a secure card, never in chat): geminiTtsKey (Gemini: images, clips and voice) or openrouterApiKey (images and clips); xaiApiKey or modelgoApiKey also work. In reason, say where to get it (aistudio.google.com/apikey, openrouter.ai/keys). Then call this tool again.",
  noTurn: "This turn has not started yet or already ended, so no clip was made.",
  notPerson: "Clips are made only for a person's own message in a chat. This turn was started another way (a routine, a webhook, an app, a guest or a room goal's coordinator), so no clip was made and nothing was spent. Tell the person they can ask for the clip in a chat.",
  noCatalog: (provider: string) => `${provider}'s list of video models could not be loaded, so the clip's price is unknown and nothing was made. Try again shortly.`,
  dailyCap: (spent: number, cap: number, clip: number) => `Bots on this computer have spent ${usdText(spent)} on clips today and the person allows ${usdText(cap)} a day, so this ${usdText(clip)} clip was not made. Tell the person it starts again after midnight, or that they can raise it in Settings → AI → Video generation.`,
} as const;

const VIDEO_EXTENSIONS = { "video/mp4": ".mp4", "video/webm": ".webm" } as const;
const path = z.string().trim().min(1).max(1000);
const requestSchema = z.object({
  prompt: z.string().trim().min(1).max(VIDEO_PROMPT_MAX_CHARS),
  seconds: z.number().int().min(1).max(30).optional(),
  aspect: z.enum(["9:16", "16:9", "1:1"]).optional(),
  resolution: z.enum(["480p", "720p", "1080p"]).optional(),
  audio: z.boolean().optional(),
  first_frame: path.optional(),
  last_frame: path.optional(),
  references: z.array(path).max(VIDEO_REFERENCES_MAX).optional(),
  save_as: path.optional(),
  model: z.string().trim().min(1).max(200).optional(),
  quote: z.boolean().optional(),
});

export interface VideoToolDeps {
  cfg: VideoCredentials;
  providers: VideoProviders;
  /** As ImageToolDeps.personTurn: a person's own line started this turn's work. */
  personTurn: boolean;
  /** The live turn's id; null when the thread has none. */
  turn: string | null;
  /** Clips started in each thread's current turn, ones still being made included. */
  clips: Map<string, { turn: string; count: number }>;
  threadId: string;
  daily: VideoDailyCap;
  folders: BotFolders;
  /** An image attached in this conversation, readable as a frame or reference although it sits outside the folders. */
  attached?: AttachedImage;
  card: (ask: MediaCardAsk) => OpenMediaCard;
  /** Copies a clip the bot saved to where the chat can play it, as attach_file would; null when it cannot be copied. */
  show: (saved: string) => Promise<MediaCardFile | null>;
  /** Where a clip is downloaded before it is moved into the bot's folder. */
  tempDir: string;
  signal: AbortSignal;
  clock?: VideoClock;
  now?: () => Date;
  /** Picks the model when the person chose none in Settings, the one the bot named first. */
  router?: Pick<MediaRouter, "videos">;
  /** Called just before a clip is sent, with the provider that bills it: the first paid clip on a key gets a line in the chat. */
  firstClip?: (provider: string, capUsd: number) => void;
}

type Outcome = { status: number; body: { text: string } | { error: string } };
const refuse = (status: number, error: string): Outcome => ({ status, body: { error } });

function defaultName(at: Date): string {
  const two = (value: number) => String(value).padStart(2, "0");
  return `videos/clip-${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}.mp4`;
}

interface Clip {
  entry: VideoProviderEntry;
  key: string;
  settings: VideoSettings;
}

/** The clips to try, best first: the one Settings give when the person chose a provider or model there, whatever the bot
 * named (a call cannot show whether the person named the model); else the routed models, the bot's named one first. A
 * refusal when none can be made. */
async function clipChoices(ask: { prompt: string; model?: string }, plan: VideoAsk, deps: VideoToolDeps): Promise<Clip[] | Outcome> {
  const named = videoChosenInSettings(deps.cfg) ? undefined : ask.model;
  if (deps.router && !videoChosenInSettings(deps.cfg)) {
    const routed = await deps.router.videos(deps.cfg, { ...plan, prompt: ask.prompt, ...(named && { model: named }) });
    if (routed.length) return routed.slice(0, ROUTE_TRIES).map(({ provider, settings }) => ({ entry: deps.providers[provider], key: videoKey(deps.cfg, provider), settings }));
  }
  const provider = videoProvider(deps.cfg);
  const entry = deps.providers[provider];
  const key = videoKey(deps.cfg, provider);
  if (!key) return refuse(409, VIDEO_MESSAGES.notSetUp);
  if (!deps.turn) return refuse(409, VIDEO_MESSAGES.noTurn);
  const catalog = await entry.catalog(key);
  if (!catalog) return refuse(502, VIDEO_MESSAGES.noCatalog(entry.name));
  const chosen = named ?? deps.cfg.videoGen?.model?.trim();
  const model = videoModelFor(catalog, entry, chosen);
  if (!model) return refuse(400, `${entry.name} has no video model ${(chosen || entry.defaultModel).slice(0, 200)}. ${named ? "Leave model out to use the person's own choice." : "Ask the person to pick another in Settings → AI → Video generation."}`);
  const settings = planVideo(model, plan);
  return typeof settings === "string" ? refuse(400, settings) : [{ entry, key, settings }];
}

export async function generateVideoForTurn(raw: unknown, deps: VideoToolDeps): Promise<Outcome> {
  const parsed = requestSchema.safeParse(raw);
  if (!parsed.success) {
    return refuse(400, `generate_video takes a prompt (1 to ${VIDEO_PROMPT_MAX_CHARS} characters) and, optionally, seconds (1 to 30), aspect (9:16, 16:9 or 1:1), resolution (480p, 720p or 1080p), audio, first_frame, last_frame, up to ${VIDEO_REFERENCES_MAX} references, save_as, model and quote.`);
  }
  const ask = parsed.data;
  if (!deps.personTurn) return refuse(403, VIDEO_MESSAGES.notPerson);
  const frameAsks = ([["first_frame", ask.first_frame], ["last_frame", ask.last_frame]] as const).flatMap(([type, file]) => file ? [{ type, file }] : []);
  const clips = await clipChoices(ask, { seconds: ask.seconds, aspect: ask.aspect, resolution: ask.resolution, audio: ask.audio, frames: frameAsks.map((frame) => frame.type), references: ask.references?.length ?? 0 }, deps);
  if (!Array.isArray(clips)) return clips;
  if (!deps.turn) return refuse(409, VIDEO_MESSAGES.noTurn);
  let [{ entry, key, settings }] = clips as [Clip, ...Clip[]];
  const described = `${settings.model}, ${videoSettingsText(settings)}`;
  if (ask.quote) return { status: 200, body: { text: `This clip would cost about ${usdText(settings.usd)} (${described}). Nothing was made.` } };

  const limit = deps.cfg.videoGen?.maxPerTurn ?? VIDEO_MAX_PER_TURN_DEFAULT;
  const counted = deps.clips.get(deps.threadId);
  const turnClips = counted?.turn === deps.turn ? counted : { turn: deps.turn, count: 0 };
  if (turnClips.count >= limit) return refuse(429, `This turn already has ${limit} clips, the most the person allows per reply. Work with what you have.`);
  // Counted before the first await, so parallel calls cannot pass the limit; a clip that never started frees its place.
  turnClips.count += 1;
  deps.clips.set(deps.threadId, turnClips);
  let sent = false;
  try {
    const images: ImageInput[] = [];
    for (const file of [...frameAsks.map((frame) => frame.file), ...ask.references ?? []]) {
      const image = await readEditImage(file, deps.folders, deps.attached);
      if (typeof image === "string") return refuse(400, image);
      images.push(image);
    }
    const target = await saveTarget(ask.save_as ?? defaultName((deps.now ?? (() => new Date()))()), deps.folders, Object.values(VIDEO_EXTENSIONS));
    if (typeof target === "string") return refuse(400, target);

    const capUsd = deps.cfg.videoGen?.dailyUsd ?? VIDEO_DAILY_USD_DEFAULT;
    if (!deps.daily.reserve(settings.usd, capUsd)) return refuse(429, VIDEO_MESSAGES.dailyCap(deps.daily.spentToday(), capUsd, settings.usd));
    await mkdir(deps.tempDir, { recursive: true, mode: 0o700 });
    const temp = join(deps.tempDir, `${randomUUID()}.part`);
    // Until the provider's own charge is known, the clip counts as its estimate: only a refusal before any job frees it.
    let spent = settings.usd, held = settings.usd;
    const card = deps.card({ tool: "generate_video", prompt: ask.prompt, aspect: settings.aspect, seconds: settings.seconds, ...(ask.save_as && { savedAs: ask.save_as }) });
    const order = (clip: VideoSettings) => ({
      settings: clip, prompt: ask.prompt,
      frames: frameAsks.map((frame, index) => ({ type: frame.type, image: images[index]! })),
      references: images.slice(frameAsks.length),
    });
    try {
      sent = true;
      deps.firstClip?.(entry.name, capUsd);
      let outcome = await makeVideo(entry, key, order(settings), temp, deps.signal, deps.clock);
      // A refusal came before any job, so nothing was charged: the next routed model makes the clip instead.
      for (const next of clips.slice(1)) {
        if (outcome.kind !== "refused" || !outcome.elsewhere || deps.signal.aborted) break;
        deps.daily.settle(held, 0);
        held = 0;
        if (!deps.daily.reserve(next.settings.usd, capUsd)) break;
        ({ entry, key, settings } = next);
        held = spent = settings.usd;
        deps.firstClip?.(entry.name, capUsd);
        outcome = await makeVideo(entry, key, order(settings), temp, deps.signal, deps.clock);
      }
      if (outcome.kind === "refused") {
        sent = false;
        spent = 0;
        card.failed(cardReason(outcome.error));
        return refuse(outcome.status, outcome.error);
      }
      if (outcome.kind !== "made") card.failed(cardReason(outcome.error));
      if (outcome.kind === "may-bill") return refuse(504, outcome.error);
      spent = outcome.usd ?? settings.usd;
      if (outcome.kind === "failed") return refuse(502, outcome.error);
      const cost = outcome.usd === null ? `about ${usdText(settings.usd)}` : usdText(outcome.usd);
      const saved = await placeFile(target, VIDEO_EXTENSIONS[outcome.mime], temp).catch(() => null);
      if (saved === null) {
        card.failed(`The clip was made for ${cost}, but it could not be saved.`);
        return refuse(500, `${entry.name} made the clip for ${cost}, but it could not be saved in your working folder. Do not make it again without asking the person.`);
      }
      const seconds = outcome.seconds ?? settings.seconds;
      const made = { model: settings.model, seconds, resolution: settings.resolution, usd: spent, ...(outcome.usd === null && { usdEstimated: true as const }) };
      const length = seconds === settings.seconds ? "" : ` It is ${seconds} s long, not the ${settings.seconds} s asked.`;
      const by = `Saved ${saved} (${videoSettingsText({ ...settings, seconds })}), made by ${settings.model} on ${entry.name} for ${cost}.${length}`;
      if (ask.save_as) {
        card.done({ ...made, savedAs: saved });
        return { status: 201, body: { text: `${by} It is a working file: the person sees only a small mark for it in the chat. Show it with attach_file when it is the result they asked for.` } };
      }
      const file = await deps.show(saved).catch(() => null);
      card.done(made, file ?? undefined);
      return { status: 201, body: { text: `${by} ${file ? card.heldForReview ? "The clip is held for the reviewed reply; do not attach it again." : "The person sees the clip in the chat now, so do not attach it again." : "Show it with attach_file when the person should see it."}` } };
    } finally {
      card.failed("The clip was not made.");
      deps.daily.settle(held, spent);
      await rm(temp, { force: true });
    }
  } finally {
    if (!sent) turnClips.count -= 1;
  }
}

export interface VideoRouteContext {
  method: string;
  path: string;
  res: ServerResponse;
  json: typeof json;
  readBody: () => Promise<unknown>;
  threadId: string;
  requireActive: () => void;
  personTurn: boolean;
  folders: BotFolders;
  speaker?: MediaCardSpeaker;
  show: VideoToolDeps["show"];
}

export function createVideoToolRoutes(deps: { config: () => VideoCredentials; providers: VideoProviders; dataDir: string; conversationImage: (threadId: string, file: string) => string | null; liveTurn: (threadId: string) => string | undefined; card: MediaCards["open"]; clock?: VideoClock; router?: VideoToolDeps["router"]; firstClip?: (threadId: string, provider: string, capUsd: number) => void }) {
  const clips = new Map<string, { turn: string; count: number }>();
  const daily = createVideoDailyCap(deps.dataDir);
  return {
    async internal(ctx: VideoRouteContext): Promise<typeof PASS | void> {
      if (ctx.method !== "POST" || ctx.path !== "/api/internal/videos/generate") return PASS;
      ctx.requireActive();
      const call = new AbortController();
      ctx.res.once("close", () => { if (!ctx.res.writableEnded) call.abort(); });
      const turn = deps.liveTurn(ctx.threadId) ?? null;
      const outcome = await generateVideoForTurn(await ctx.readBody(), {
        cfg: deps.config(), providers: deps.providers, personTurn: ctx.personTurn, turn, clips, threadId: ctx.threadId,
        card: (ask) => deps.card({ threadId: ctx.threadId, turnId: turn!, from: ctx.speaker }, ask), show: ctx.show,
        daily, folders: ctx.folders, attached: (file) => deps.conversationImage(ctx.threadId, file), tempDir: join(deps.dataDir, "video-tmp"), signal: call.signal, clock: deps.clock, router: deps.router,
        ...(deps.firstClip && { firstClip: (provider: string, capUsd: number) => deps.firstClip!(ctx.threadId, provider, capUsd) }),
      });
      ctx.json(ctx.res, outcome.status, outcome.body);
    },
  };
}
