// Shared OpenAI-compatible local TTS server client (Chatterbox, Kokoro, and compatible wrappers).
// The server address and model id are settings, not secrets (the server is the user's own machine): shown in full.
import { setTimeout as delay } from "node:timers/promises";

import type { Audio, Voice } from "./elevenlabs.ts";
import { readAudioBody } from "./audio-body.ts";

export function apiRoot(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  return /\/v1$/i.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

async function safeJson(res: Response): Promise<any> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function message(status: number, what: string, body: any): string {
  const theirs =
    (typeof body?.error === "string" && body.error.trim()) ||
    (typeof body?.error?.message === "string" && body.error.message.trim()) ||
    (typeof body?.detail === "string" && body.detail.trim()) ||
    (typeof body?.message === "string" && body.message.trim()) ||
    "";
  return theirs ? `${what} failed: ${theirs}` : `${what} failed (${status})`;
}

async function request(url: string, init: RequestInit, what: string, baseUrl: string, serverLabel: string): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (e) {
    if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) {
      throw new Error(`${what} timed out — the ${serverLabel} server at ${baseUrl.trim()} did not answer`);
    }
    throw new Error(`couldn't reach the ${serverLabel} server at ${baseUrl.trim()} — check that it is running`);
  }
}

export async function fetchLocalVoiceList(
  url: string,
  baseUrl: string,
  serverLabel: string,
  read: (body: any) => Voice[],
): Promise<Voice[]> {
  try {
    const res = await request(
      url,
      { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) },
      "listing voices",
      baseUrl,
      serverLabel,
    );
    return res.ok ? read(await safeJson(res)).filter((v) => v.id) : [];
  } catch {
    return [];
  }
}

/** A self-hosted server may generate one clip at a time and answer the rest 429 or 503
 * (one generating, one waiting, then 429 "server busy: queue full"), while the renderer asks for several blocks ahead. */
const BUSY = new Set([429, 503]);
const BUSY_BACKOFF_MS = [250, 500, 1000];
const MAX_BUSY_DELAY_MS = 60_000;

export function retryAfterDelayMs(res: Response, attempt: number): number {
  const raw = res.headers.get("retry-after")?.trim();
  let ms: number | undefined;
  if (raw) {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) ms = seconds * 1000;
    else {
      const when = Date.parse(raw);
      if (Number.isFinite(when)) ms = Math.max(0, when - Date.now());
    }
  }
  if (ms === undefined) ms = BUSY_BACKOFF_MS[Math.min(attempt, BUSY_BACKOFF_MS.length - 1)]!;
  return Math.min(ms, MAX_BUSY_DELAY_MS);
}

/** wav: every browser plays it and every compatible server makes it. The server's own content-type wins. */
export async function synthesizeOpenAiCompat(options: {
  text: string;
  voiceId: string;
  baseUrl: string;
  model?: string;
  defaultModel: string;
  serverLabel: string;
  signal?: AbortSignal;
}): Promise<Audio> {
  const { text, voiceId, baseUrl, model, defaultModel, serverLabel, signal } = options;
  const deadline = AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]);
  const init: RequestInit = {
    method: "POST",
    headers: { "content-type": "application/json", accept: "audio/wav" },
    body: JSON.stringify({ model: model?.trim() || defaultModel, input: text, voice: voiceId, response_format: "wav" }),
    signal: deadline,
  };
  let res = await request(`${apiRoot(baseUrl)}/audio/speech`, init, "speaking", baseUrl, serverLabel);
  for (let attempt = 0; BUSY.has(res.status); attempt += 1) {
    await res.body?.cancel().catch(() => {});
    try {
      await delay(retryAfterDelayMs(res, attempt), undefined, { signal: deadline });
    } catch {
      throw new Error(`speaking timed out — the ${serverLabel} server at ${baseUrl.trim()} stayed busy`);
    }
    res = await request(`${apiRoot(baseUrl)}/audio/speech`, init, "speaking", baseUrl, serverLabel);
  }
  if (!res.ok) throw new Error(message(res.status, "speaking", await safeJson(res)));
  const header = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  const mime =
    header === "audio/mpeg" || header === "audio/mp3"
      ? "audio/mpeg"
      : header === "audio/x-wav"
        ? "audio/wav"
        : header.startsWith("audio/")
          ? header
          : "audio/wav";
  return { bytes: await readAudioBody(res, "speech"), mime };
}
