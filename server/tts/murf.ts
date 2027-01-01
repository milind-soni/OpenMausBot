import { z } from "zod";
import { readAudioBody, MAX_AUDIO_BYTES, AudioTooLargeError } from "./audio-body.ts";
import { joinMp3 } from "./audio-length.ts";
import type { Audio, VerifyResult, Voice } from "./elevenlabs.ts";
import { splitForRequests } from "./speech-text.ts";

const VOICES_API = "https://api.murf.ai/v1/speech/voices";
/** Murf routes this host to its nearest region. */
const SPEECH_API = "https://global.api.murf.ai/v1/speech/stream";
const MODEL = "falcon-2.1";
/** Murf answers 400 to a longer text. */
export const MURF_MAX_CHARS = 3_000;

const text = z.string().nullish();
const voiceList = z.array(z.object({
  voiceId: text, displayName: text, locale: text, accent: text, description: text, displayLanguage: text,
  supportedLocales: z.record(z.string(), z.object({ detail: text })).nullish(),
}));

const KEY_REJECTED = "Murf AI rejected the API key. Check the key in Settings.";

async function request(url: string, key: string, init: RequestInit, what: string, timeoutMs: number, signal?: AbortSignal): Promise<Uint8Array> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const headers = new Headers(init.headers);
  // fetch names the value of a header it cannot send in its error.
  try { headers.set("api-key", key); } catch { throw new Error(KEY_REJECTED); }
  let response: Response;
  try {
    response = await fetch(url, { ...init, headers, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (response.ok) return await readAudioBody(response, what);
  } catch (error) {
    if (error instanceof AudioTooLargeError) throw error;
    if (signal?.aborted) throw new Error("Murf AI speech was cancelled.");
    if (timeout.aborted) throw new Error("Murf AI did not answer in time. Try again.");
    throw new Error("Could not reach Murf AI. Check your connection.");
  }
  await response.body?.cancel().catch(() => {});
  // Remote errors can echo a credential or private transcript.
  const { status } = response;
  if (status === 401 || status === 403) throw new Error(KEY_REJECTED);
  if (status === 402) throw new Error("The Murf AI account needs credits to generate speech.");
  if (status === 429) throw new Error("Murf AI is rate-limiting requests. Wait a moment and try again.");
  throw new Error(`Murf AI request failed (HTTP ${status}). Check your voice and try again.`);
}

const requestVoices = (key: string) => request(`${VOICES_API}?model=${MODEL}`, key, {}, "Murf AI voice list", 20_000);

export async function verifyKey(key: string): Promise<VerifyResult> {
  try {
    await requestVoices(key);
    return { ok: true };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "Could not check the Murf AI key." };
  }
}

export async function listVoices(key: string, { query }: { query?: string } = {}): Promise<Voice[]> {
  const bytes = await requestVoices(key);
  let body: unknown;
  try { body = JSON.parse(Buffer.from(bytes).toString("utf-8")); } catch { body = null; }
  const parsed = voiceList.safeParse(body);
  if (!parsed.success) throw new Error("Murf AI returned an invalid voice list. Try again later.");
  const needle = query?.trim().toLowerCase() ?? "";
  return parsed.data.flatMap((voice): Voice[] => {
    if (!voice.voiceId) return [];
    const locales = Object.entries(voice.supportedLocales ?? {}).flatMap(([locale, { detail }]) => [locale, detail]);
    const searched = [voice.voiceId, voice.displayName, voice.locale, voice.accent, voice.description, voice.displayLanguage, ...locales];
    if (needle && !searched.some((value) => value?.toLowerCase().includes(needle))) return [];
    const home = voice.locale ? voice.supportedLocales?.[voice.locale]?.detail : undefined;
    const description = [home || voice.accent, voice.description].filter(Boolean).join(" · ");
    return [{
      id: voice.voiceId,
      label: voice.displayName || voice.voiceId,
      ...(voice.locale ? { locale: voice.locale } : {}),
      ...(description ? { description } : {}),
    }];
  });
}

const isMp3 = (bytes: Uint8Array): boolean =>
  (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) || (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0);

async function speakPart(part: string, voiceId: string, key: string, signal?: AbortSignal): Promise<Uint8Array> {
  const bytes = await request(SPEECH_API, key, {
    method: "POST",
    // No accept header: Murf answers 406 to audio/mpeg, even for MP3.
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, voiceId, text: part, format: "MP3", channelType: "MONO", sampleRate: 24_000 }),
  }, "Murf AI speech", 60_000, signal);
  if (!bytes.length) throw new Error("Murf AI returned empty audio. Try again.");
  if (!isMp3(bytes)) throw new Error("Murf AI returned an unexpected audio format. Try again later.");
  return bytes;
}

export async function synthesize(spoken: string, voiceId: string, key: string, signal?: AbortSignal): Promise<Audio> {
  const clips: Uint8Array[] = [];
  let size = 0;
  // One at a time: a Murf account speaks as few as two requests at once.
  for (const part of splitForRequests(spoken, MURF_MAX_CHARS)) {
    const clip = await speakPart(part, voiceId, key, signal);
    size += clip.byteLength;
    if (size > MAX_AUDIO_BYTES) throw new AudioTooLargeError("Murf AI speech");
    clips.push(clip);
  }
  return { bytes: joinMp3(clips), mime: "audio/mpeg" };
}
