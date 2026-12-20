import { rm } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { basename, join } from "node:path";
import { z } from "zod";

import { placeFile, saveTarget } from "../bot-file-save.ts";
import type { AppConfig } from "../config.ts";
import { SPEECH_TEXT_MAX_CHARS } from "../drivers/agents-speech-tools.ts";
import type { json } from "../harness/http.ts";
import type { BotFolders } from "../pages/bundle.ts";
import { AUDIO_FORMATS, audioSeconds } from "../tts/audio-length.ts";
import type { Audio } from "../tts/elevenlabs.ts";
import { voiceNoteFailure } from "../tts/errors.ts";
import { speak, voiceProvider, voiceReady, type VoiceProvider } from "../tts/index.ts";
import { synthesizeSystem, systemVoicesAvailable } from "../tts/system-voices.ts";
import { PASS } from "./table.ts";

/** A voiceover is one file per beat: a long video's beats, each redone a few times, and no runaway loop. */
export const SPEECH_MAX_PER_TURN = 20;

export const SPEECH_MESSAGES = {
  notSetUp: "You have no voice set up, so nothing was spoken. Ask the person to pick a voice in your profile's Voice settings.",
  noTurn: "This turn has not started yet or already ended, so nothing was spoken.",
  notPerson: "Speech is made only for a person's own message in a chat. This turn was started another way (a routine, a webhook, an app, a guest or a room goal's coordinator), so nothing was spoken. Tell the person they can ask for it in a chat.",
  perTurn: `This turn already has ${SPEECH_MAX_PER_TURN} audio files, the most one reply may make. Work with what you have.`,
} as const;

const PROVIDER_NAMES: Record<VoiceProvider, string> = {
  elevenlabs: "ElevenLabs", fish: "Fish Audio", system: "system", chatterbox: "Chatterbox", xai: "Grok",
  gemini: "Gemini", openai: "OpenAI", deepseek: "DeepSeek", cartesia: "Cartesia", minimax: "MiniMax",
};
const EXTENSIONS = [...new Set(Object.values(AUDIO_FORMATS).map((format) => format.extension))];
const requestSchema = z.object({
  text: z.string().trim().min(1).max(SPEECH_TEXT_MAX_CHARS),
  save_as: z.string().trim().min(1).max(1000).optional(),
});

/** A voice the bot may speak with right now. */
export interface SpeechVoice {
  /** The voice provider as the person knows it, such as ElevenLabs. */
  provider: string;
  speak: (text: string, signal: AbortSignal) => Promise<Audio>;
}

export interface SpeechToolDeps {
  /** As ImageToolDeps.personTurn: a person's own line started this turn's work. */
  personTurn: boolean;
  /** null when no voice is ready for this bot. */
  voice: SpeechVoice | null;
  /** The live turn's id; null when the thread has none. */
  turn: string | null;
  /** Files started in each thread's current turn, ones still being spoken included. */
  made: Map<string, { turn: string; count: number }>;
  threadId: string;
  folders: BotFolders;
  signal: AbortSignal;
  now?: () => Date;
  ffprobe?: string;
}

type Outcome = { status: number; body: { text: string } | { error: string } };
const refuse = (status: number, error: string): Outcome => ({ status, body: { error } });

function defaultName(at: Date): string {
  const two = (value: number) => String(value).padStart(2, "0");
  return `audio/speech-${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}.mp3`;
}

export async function generateSpeechForTurn(raw: unknown, deps: SpeechToolDeps): Promise<Outcome> {
  const parsed = requestSchema.safeParse(raw);
  if (!parsed.success) return refuse(400, `generate_speech takes text (1 to ${SPEECH_TEXT_MAX_CHARS} characters) and, optionally, a save_as path.`);
  if (!deps.personTurn) return refuse(403, SPEECH_MESSAGES.notPerson);
  const { voice } = deps;
  if (!voice) return refuse(409, SPEECH_MESSAGES.notSetUp);
  if (!deps.turn) return refuse(409, SPEECH_MESSAGES.noTurn);

  const counted = deps.made.get(deps.threadId);
  const turnFiles = counted?.turn === deps.turn ? counted : { turn: deps.turn, count: 0 };
  if (turnFiles.count >= SPEECH_MAX_PER_TURN) return refuse(429, SPEECH_MESSAGES.perTurn);
  // Counted before the first await, so parallel calls cannot pass the limit; a file never spoken frees its place.
  turnFiles.count += 1;
  deps.made.set(deps.threadId, turnFiles);
  let spoken = false;
  try {
    const target = await saveTarget(parsed.data.save_as ?? defaultName((deps.now ?? (() => new Date()))()), deps.folders, EXTENSIONS);
    if (typeof target === "string") return refuse(400, target);
    let audio: Audio;
    try {
      audio = await voice.speak(parsed.data.text, deps.signal);
    } catch (error) {
      const failure = voiceNoteFailure(error);
      if (failure) return refuse(failure.status, failure.body.error);
      throw error;
    }
    spoken = true;
    const format = AUDIO_FORMATS[audio.mime];
    if (!format) return refuse(502, `Your ${voice.provider} voice answered with ${audio.mime.slice(0, 60) || "untyped"} audio, which cannot be saved as MP3 or WAV.`);
    const saved = await placeFile(target, format.extension, Buffer.from(audio.bytes));
    const file = join(target.dir, basename(saved));
    const seconds = await audioSeconds(file, audio.bytes, format, deps.ffprobe);
    if (seconds === undefined) {
      await rm(file, { force: true });
      return refuse(502, `Your ${voice.provider} voice answered with audio whose length could not be read, so nothing was saved.`);
    }
    return { status: 201, body: { text: `Saved ${saved} (${seconds.toFixed(2)} s), spoken with your ${voice.provider} voice.` } };
  } finally {
    if (!spoken) turnFiles.count -= 1;
  }
}

export interface SpeechRouteContext {
  method: string;
  path: string;
  res: ServerResponse;
  json: typeof json;
  readBody: () => Promise<unknown>;
  threadId: string;
  requireActive: () => void;
  personTurn: boolean;
  folders: BotFolders;
  /** The bot speaking in this thread. */
  bot: () => { voice?: string; voiceNotes?: boolean };
}

/** This computer's own voices: its default speaks when no voice is chosen. */
const SYSTEM_VOICE = { available: () => systemVoicesAvailable(), speak: (text: string) => synthesizeSystem(text, undefined) };

export function createSpeechToolRoutes(deps: { config: () => AppConfig; liveTurn: (threadId: string) => string | undefined; speak?: typeof speak; systemVoice?: typeof SYSTEM_VOICE }) {
  const made = new Map<string, { turn: string; count: number }>();
  const say = deps.speak ?? speak;
  const system = deps.systemVoice ?? SYSTEM_VOICE;
  return {
    async internal(ctx: SpeechRouteContext): Promise<typeof PASS | void> {
      if (ctx.method !== "POST" || ctx.path !== "/api/internal/speech/generate") return PASS;
      ctx.requireActive();
      const cfg = deps.config();
      const bot = ctx.bot();
      // Advertisement is presentation only: the voice is checked again on every call. Voice notes being off does not stop speech.
      const voice = voiceReady(cfg, bot.voice)
        ? { provider: PROVIDER_NAMES[voiceProvider(cfg)], speak: async (text: string, signal: AbortSignal) => say(cfg, text, bot.voice, undefined, signal) }
        : system.available() ? { provider: PROVIDER_NAMES.system, speak: (text: string) => system.speak(text) } : null;
      const call = new AbortController();
      ctx.res.once("close", () => { if (!ctx.res.writableEnded) call.abort(); });
      const outcome = await generateSpeechForTurn(await ctx.readBody(), {
        personTurn: ctx.personTurn, voice, turn: deps.liveTurn(ctx.threadId) ?? null, made, threadId: ctx.threadId, folders: ctx.folders, signal: call.signal,
      });
      ctx.json(ctx.res, outcome.status, outcome.body);
    },
  };
}
