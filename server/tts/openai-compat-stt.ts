// OpenAI-compatible speech-to-text client (POST /v1/audio/transcriptions).
// Runs on the harness so an optional API key never leaves the server.
import { userErrorThrown } from "../user-errors.ts";
import { recordingName, TRANSCRIBE_TIMEOUT_MS, transcribeFailure, type RecordingMime } from "./audio-refused.ts";

export const DEFAULT_STT_MODEL = "whisper-1";
export const OPENAI_STT_MODEL = "gpt-transcribe";
const MAX_JSON_BYTES = 256 * 1024;

export interface OpenAiCompatSttOptions {
  baseUrl: string;
  model?: string;
  key?: string;
  language?: string;
}

export function apiRoot(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  return /\/v1$/i.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

/** Default model when sttModel is omitted. OpenAI retires whisper-1 on 2027-02-26 in favor of gpt-transcribe. */
export function defaultSttModel(baseUrl: string): string {
  try {
    const { protocol, hostname } = new URL(baseUrl.trim());
    if ((protocol === "http:" || protocol === "https:") && hostname.toLowerCase().replace(/\.$/, "") === "api.openai.com") {
      return OPENAI_STT_MODEL;
    }
  } catch {
    // Fall back to the generic OpenAI-compatible default.
  }
  return DEFAULT_STT_MODEL;
}

/** OpenAI's gpt-transcribe family expects `languages[]` rather than the legacy singular `language` field. */
function usesLanguagesArray(model: string): boolean {
  return /^gpt-transcribe(?:-|$)/i.test(model);
}

async function readBoundedText(response: Response, max: number): Promise<string> {
  const encoding = response.headers.get("content-encoding")?.trim().toLowerCase();
  const declared = !encoding || encoding === "identity" ? Number(response.headers.get("content-length") ?? 0) : 0;
  if (declared > max) {
    await response.body?.cancel().catch(() => {});
    throw new Error("The speech-to-text server returned too large a response.");
  }
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new Error("The speech-to-text server returned too large a response.");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, size).toString("utf8");
}

function errorMessage(status: number): string {
  if (status === 401 || status === 403) {
    return "The speech-to-text server rejected the API key. Check the key in Settings → AI → Other services.";
  }
  if (status === 429) return "The speech-to-text server is rate-limiting requests. Wait a moment and try again.";
  if (status === 400 || status === 415 || status === 422) return "The speech-to-text server could not hear that recording.";
  if (status >= 500) return "The speech-to-text server is unavailable right now. Try again later.";
  return `hearing you failed (${status})`;
}

export async function transcribe(
  audio: Uint8Array,
  mime: RecordingMime,
  options: OpenAiCompatSttOptions,
  signal: AbortSignal = AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS),
): Promise<string> {
  const model = options.model?.trim() || defaultSttModel(options.baseUrl);
  const form = new FormData();
  form.append("file", new Blob([audio as Uint8Array<ArrayBuffer>], { type: mime }), recordingName(mime));
  form.append("model", model);
  form.append("response_format", "json");
  const language = options.language?.trim();
  if (language) form.append(usesLanguagesArray(model) ? "languages[]" : "language", language);

  const headers: Record<string, string> = { accept: "application/json" };
  const key = options.key?.trim();
  if (key) headers.authorization = `Bearer ${key}`;

  let res: Response;
  try {
    res = await fetch(`${apiRoot(options.baseUrl)}/audio/transcriptions`, {
      method: "POST",
      headers,
      body: form,
      redirect: "error",
      signal,
    });
  } catch {
    throw userErrorThrown("serverError.voice.openaiCompatTranscribeConnection");
  }

  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    // Remote error bodies can echo credentials or spoken audio transcripts.
    throw transcribeFailure(res.status, errorMessage(res.status));
  }

  const raw = await readBoundedText(res, MAX_JSON_BYTES);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw userErrorThrown("serverError.voice.openaiCompatTranscribeConnection");
  }
  const text = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>).text : undefined;
  if (typeof text !== "string") throw userErrorThrown("serverError.voice.openaiCompatTranscribeConnection");
  return text.trim();
}
