// The server address and model id are settings, not secrets (the server is the user's own machine): shown in full.
import type { Audio, Voice } from "./elevenlabs.ts";
import { apiRoot, fetchLocalVoiceList, synthesizeOpenAiCompat } from "./local-openai.ts";

export { apiRoot, retryAfterDelayMs } from "./local-openai.ts";

export const DEFAULT_MODEL = "chatterbox-turbo";

/** Most Chatterbox servers speak with one built-in voice unless told otherwise. */
export const FALLBACK_VOICES: Voice[] = [
  { id: "default", label: "Default", description: "the server's built-in Chatterbox voice" },
];

/** /audio/voices names real voices; /models names models (Kokoro-FastAPI answers both), so it is only a fallback. */
export async function listChatterboxVoices(baseUrl: string): Promise<Voice[]> {
  const voices = await fetchLocalVoiceList(`${apiRoot(baseUrl)}/audio/voices`, baseUrl, "Chatterbox", (body) =>
    (body?.voices ?? []).map((entry: any): Voice => {
      // Chatterbox-TTS-Server returns filename strings; its docs describe { filename, display_name } objects.
      if (typeof entry === "string") return { id: entry, label: entry };
      const id = String(entry?.filename ?? entry?.id ?? "");
      return { id, label: String(entry?.display_name ?? entry?.name ?? id) };
    }),
  );
  if (voices.length) return voices;
  const models = await fetchLocalVoiceList(`${apiRoot(baseUrl)}/models`, baseUrl, "Chatterbox", (body) =>
    (body?.data ?? []).map((m: any): Voice => ({ id: String(m?.id ?? ""), label: String(m?.id ?? "") })),
  );
  return models.length ? models : FALLBACK_VOICES;
}

/** wav: every browser plays it and every compatible server makes it. The server's own content-type wins. */
export function synthesizeChatterbox(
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
    serverLabel: "Chatterbox",
    signal,
  });
}
