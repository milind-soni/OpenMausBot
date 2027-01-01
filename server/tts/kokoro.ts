// Kokoro TTS (hexgrad/kokoro) through a local OpenAI-compatible server such as Kokoro-FastAPI.
import type { Audio, Voice } from "./elevenlabs.ts";
import { apiRoot, fetchLocalVoiceList, synthesizeOpenAiCompat } from "./local-openai.ts";

export { apiRoot, retryAfterDelayMs } from "./local-openai.ts";

export const DEFAULT_MODEL = "kokoro";
export const DEFAULT_BASE_URL = "http://127.0.0.1:8880";

const KOKORO_LANGUAGE: Record<string, string> = {
  a: "US",
  b: "UK",
  e: "Spanish",
  f: "French",
  h: "Hindi",
  i: "Italian",
  j: "Japanese",
  p: "Portuguese",
  z: "Mandarin",
};

const KOKORO_GENDER: Record<string, string> = {
  f: "Female",
  m: "Male",
};

/** Well-known built-in Kokoro-82M voices used when a server does not expose /v1/audio/voices. */
export const FALLBACK_VOICES: Voice[] = [
  { id: "af_heart", label: "Heart (US Female)", description: "Kokoro US Female voice" },
  { id: "af_bella", label: "Bella (US Female)", description: "Kokoro US Female voice" },
  { id: "am_michael", label: "Michael (US Male)", description: "Kokoro US Male voice" },
  { id: "bf_emma", label: "Emma (UK Female)", description: "Kokoro UK Female voice" },
  { id: "bm_george", label: "George (UK Male)", description: "Kokoro UK Male voice" },
];

/** Formats standard Kokoro voice ids such as `af_heart` into readable labels while keeping custom names verbatim. */
export function formatKokoroVoice(id: string, explicitLabel?: string): Voice {
  const cleanId = id.trim();
  const labelOverride = explicitLabel?.trim();
  const match = /^([abefhijpz])([fm])_([a-z0-9][a-z0-9_-]*)$/i.exec(cleanId);
  if (!match) {
    return { id: cleanId, label: labelOverride || cleanId };
  }
  const language = KOKORO_LANGUAGE[match[1]!.toLowerCase()]!;
  const gender = KOKORO_GENDER[match[2]!.toLowerCase()]!;
  const spokenName = match[3]!
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join(" ");
  const label = labelOverride && labelOverride !== cleanId ? labelOverride : `${spokenName} (${language} ${gender})`;
  return { id: cleanId, label, description: `Kokoro ${language} ${gender} voice` };
}

/** Lists voices from /v1/audio/voices without falling back to /v1/models (which returns model ids such as "kokoro"). */
export async function listKokoroVoices(baseUrl: string): Promise<Voice[]> {
  const voices = await fetchLocalVoiceList(`${apiRoot(baseUrl)}/audio/voices`, baseUrl, "Kokoro", (body) => {
    const raw = Array.isArray(body) ? body : Array.isArray(body?.voices) ? body.voices : [];
    const seen = new Set<string>();
    const out: Voice[] = [];
    for (const entry of raw) {
      let voice: Voice | null = null;
      if (typeof entry === "string") {
        const id = entry.trim();
        if (id) voice = formatKokoroVoice(id);
      } else if (entry && typeof entry === "object") {
        const id = String(entry.id ?? entry.voice ?? entry.filename ?? "").trim();
        if (id) {
          const explicit = typeof entry.display_name === "string" ? entry.display_name : typeof entry.name === "string" ? entry.name : undefined;
          voice = formatKokoroVoice(id, explicit);
        }
      }
      if (voice && !seen.has(voice.id)) {
        seen.add(voice.id);
        out.push(voice);
      }
    }
    return out;
  });
  return voices.length ? voices : FALLBACK_VOICES;
}

export function synthesizeKokoro(
  text: string,
  voiceId: string,
  baseUrl: string,
  model?: string,
  signal?: AbortSignal,
): Promise<Audio> {
  return synthesizeOpenAiCompat({
    text,
    voiceId,
    baseUrl,
    model,
    defaultModel: DEFAULT_MODEL,
    serverLabel: "Kokoro",
    signal,
  });
}
