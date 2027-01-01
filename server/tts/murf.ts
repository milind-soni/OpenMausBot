import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { AudioTooLargeError, readAudioBody } from "./audio-body.ts";
import { joinMp3 } from "./audio-length.ts";
import { retryAfterDelayMs } from "./chatterbox.ts";
import type { Audio, VerifyResult, Voice } from "./elevenlabs.ts";
import { splitForRequests } from "./speech-text.ts";

const VOICES_API = "https://api.murf.ai/v1/speech/voices";
/** Murf routes this host to its nearest region. */
const SPEECH_API = "https://global.api.murf.ai/v1/speech/stream";
const MODEL = "falcon-2.1";
/** Murf answers 400 to a longer text. */
export const MURF_MAX_CHARS = 3_000;
/** falcon-2.1 sends 24 kHz MP3 at 160 kb/s and has no bitrate setting: about 4 KB for each Chinese character. */
const MAX_SPEECH_BYTES = 32 * 1024 * 1024;
/** falcon-2.1 took 9.9 s for 436 Chinese characters. */
const SPEECH_MS_PER_CHAR = 25;
const CLONES_TIMEOUT_MS = 4_000;
const BUSY = new Set([429, 503]);
const BUSY_RETRIES = 4;
const BUSY_WAIT_MIN_MS = 250;
const BUSY_WAIT_MAX_MS = 10_000;

const text = z.string().nullish();
const voiceEntry = z.object({
  voiceId: text, displayName: text, tag: text, locale: text, accent: text, description: text, displayLanguage: text,
  supportedLocales: z.record(z.string(), z.object({ detail: text }).nullish()).nullish(),
});

const KEY_REJECTED = "Murf AI rejected the API key. Use an active key that starts with ap2_, from murf.ai/api/dashboard.";

function refusal(status: number): Error {
  if (status === 401) return new Error(KEY_REJECTED);
  if (status === 402) return new Error("The Murf AI account needs credits to generate speech.");
  if (status === 403) return new Error("Murf AI does not let this key do that. Check what your Murf AI plan includes.");
  if (status === 429) return new Error("Murf AI is rate-limiting requests. Wait a moment and try again.");
  if (status === 408 || status >= 500) return new Error(`Murf AI is unavailable right now (HTTP ${status}). Try again later.`);
  return new Error(`Murf AI request failed (HTTP ${status}). Check your voice and try again.`);
}

/** How long to wait before asking a busy Murf again, or undefined when it asks for longer than a listener would wait. */
function busyWait(response: Response, attempt: number): number | undefined {
  if (!BUSY.has(response.status) || attempt >= BUSY_RETRIES) return undefined;
  const asked = retryAfterDelayMs(response, attempt);
  return asked > BUSY_WAIT_MAX_MS ? undefined : Math.max(asked, BUSY_WAIT_MIN_MS) + Math.random() * BUSY_WAIT_MIN_MS;
}

interface Call { what: string; timeoutMs: number; signal?: AbortSignal; maxBytes?: number; retryBusy?: boolean }

async function request(url: string, key: string, init: RequestInit, { what, timeoutMs, signal, maxBytes, retryBusy = false }: Call): Promise<Uint8Array> {
  const headers = new Headers(init.headers);
  // Node's Headers quotes a value it refuses in its error.
  try { headers.set("api-key", key); } catch { throw new Error(KEY_REJECTED); }
  const timeout = AbortSignal.timeout(timeoutMs);
  const within = signal ? AbortSignal.any([signal, timeout]) : timeout;
  for (let attempt = 0; ; attempt += 1) {
    let status: number;
    try {
      const response = await fetch(url, { ...init, headers, redirect: "error", signal: within });
      if (response.ok) return await readAudioBody(response, what, undefined, maxBytes);
      // Security: remote errors can echo a credential or private transcript, so the body is never read.
      await response.body?.cancel().catch(() => {});
      status = response.status;
      const wait = retryBusy ? busyWait(response, attempt) : undefined;
      if (wait !== undefined) {
        await delay(wait, undefined, { signal: within });
        continue;
      }
    } catch (error) {
      if (error instanceof AudioTooLargeError) throw error;
      if (signal?.aborted) throw new Error("Murf AI speech was cancelled.");
      if (timeout.aborted) throw new Error("Murf AI did not answer in time. Try again.");
      throw new Error("Could not reach Murf AI. Check your connection.");
    }
    throw refusal(status);
  }
}

const STOCK_VOICES = `?model=${MODEL}`;
const requestVoices = (key: string, path = STOCK_VOICES, timeoutMs = 20_000) => request(`${VOICES_API}${path}`, key, {}, { what: "Murf AI voice list", timeoutMs });

export async function verifyKey(key: string): Promise<VerifyResult> {
  // Murf requires this prefix for speech and does not say that its voice list refuses a key without it.
  if (!key.startsWith("ap2_")) return { ok: false, message: KEY_REJECTED };
  try {
    await requestVoices(key);
    return { ok: true };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "Could not check the Murf AI key." };
  }
}

async function fetchVoices(key: string, path?: string, timeoutMs?: number): Promise<Array<z.output<typeof voiceEntry>>> {
  const bytes = await requestVoices(key, path, timeoutMs);
  let body: unknown;
  try { body = JSON.parse(Buffer.from(bytes).toString("utf-8")); } catch { body = null; }
  const entries = Array.isArray(body) ? body : undefined;
  const voices = entries?.flatMap((entry) => voiceEntry.safeParse(entry).data ?? []);
  if (!voices || (entries?.length && !voices.length)) throw new Error("Murf AI returned an invalid voice list. Try again later.");
  return voices;
}

export async function listVoices(key: string, { query }: { query?: string } = {}): Promise<Voice[]> {
  const [cloned, stock] = await Promise.all([
    // Murf answers 403 to a workspace without cloning.
    fetchVoices(key, "/cloned", CLONES_TIMEOUT_MS).catch(() => []),
    fetchVoices(key),
  ]);
  const needle = query?.trim().toLowerCase() ?? "";
  return [...cloned, ...stock].flatMap((voice): Voice[] => {
    if (!voice.voiceId) return [];
    const locales = Object.entries(voice.supportedLocales ?? {}).flatMap(([locale, spoken]) => [locale, spoken?.detail]);
    const searched = [voice.voiceId, voice.displayName, voice.tag, voice.locale, voice.accent, voice.description, voice.displayLanguage, ...locales];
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

const EMPTY_AUDIO = "Murf AI returned empty audio. Try again.";

const isMp3 = (bytes: Uint8Array): boolean =>
  (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) || (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0);

async function speakPart(part: string, voiceId: string, key: string, signal?: AbortSignal): Promise<Uint8Array> {
  const bytes = await request(SPEECH_API, key, {
    method: "POST",
    // No accept header: Murf answers 406 to audio/mpeg, even for MP3.
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, voiceId, text: part, format: "MP3", channelType: "MONO", sampleRate: 24_000 }),
  }, { what: "Murf AI speech", timeoutMs: 60_000 + part.length * SPEECH_MS_PER_CHAR, signal, maxBytes: MAX_SPEECH_BYTES, retryBusy: true });
  if (!bytes.length) throw new Error(EMPTY_AUDIO);
  if (!isMp3(bytes)) throw new Error("Murf AI returned an unexpected audio format. Try again later.");
  return bytes;
}

export async function synthesize(spoken: string, voiceId: string, key: string, signal?: AbortSignal): Promise<Audio> {
  const clips: Uint8Array[] = [];
  let size = 0;
  // falcon-2.1 reads text between slashes in double quotes, such as a quoted folder, as IPA.
  const plain = spoken.replace(/["“”]+(\/(?:[^"“”]*\/)?)["“”]+/g, "$1");
  // One at a time: Murf limits how many requests an account runs at once, and other clips share that limit.
  for (const part of splitForRequests(plain, MURF_MAX_CHARS)) {
    const clip = await speakPart(part, voiceId, key, signal);
    size += clip.byteLength;
    if (size > MAX_SPEECH_BYTES) throw new AudioTooLargeError("Murf AI speech", MAX_SPEECH_BYTES);
    clips.push(clip);
  }
  // falcon-2.1 answers a longer text with one whole MP3 after another, each with its own headers.
  const bytes = joinMp3(clips);
  if (!bytes.length) throw new Error(EMPTY_AUDIO);
  return { bytes, mime: "audio/mpeg" };
}
