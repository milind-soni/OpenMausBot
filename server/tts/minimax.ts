import { z } from "zod";
import { readAudioBody } from "./audio-body.ts";
import type { Audio, VerifyResult, Voice } from "./elevenlabs.ts";
import { DEFAULT_MINIMAX_MODEL, miniMaxVoiceId, type MiniMaxRegion } from "../../shared/minimax-voice.ts";

const hosts: Record<MiniMaxRegion, string> = { global: "https://api.minimax.io", cn: "https://api.minimaxi.com" };
const status = z.object({ status_code: z.number() });
const voice = z.object({ voice_id: z.string().min(1), voice_name: z.string().optional(), description: z.union([z.string(), z.array(z.string())]).optional() });
const voices = z.object({
  system_voice: z.array(voice).optional(), voice_cloning: z.array(voice).optional(), voice_generation: z.array(voice).optional(),
  has_more: z.boolean().optional(), next_cursor: z.string().nullish(),
});
const synthesis = z.object({ data: z.object({ audio: z.string().min(2).regex(/^[0-9a-f]+$/i).refine((value) => value.length % 2 === 0) }) });

export interface MiniMaxSynthesis { speed?: number; vol?: number; pitch?: number }

function failure(code: number): Error {
  if (code === 401 || code === 403 || code === 1004) return new Error("MiniMax rejected the API key or its permissions. Check the key and region in Voice settings.");
  if (code === 402 || code === 1008) return new Error("The MiniMax account needs credits to generate speech.");
  if (code === 429 || code === 1002 || code === 1039) return new Error("MiniMax is rate-limiting requests. Try again later.");
  return new Error(`MiniMax request failed (code ${code}). Check your voice, model and region.`);
}

async function request(path: "/v1/get_voice" | "/v1/t2a_v2", key: string, region: MiniMaxRegion, body: unknown, signal?: AbortSignal): Promise<unknown> {
  const timeout = AbortSignal.timeout(path === "/v1/t2a_v2" ? 60_000 : 20_000);
  let response: Response;
  try {
    response = await fetch(hosts[region] + path, {
      method: "POST", redirect: "error",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch {
    if (signal?.aborted) throw new Error("MiniMax speech was cancelled.");
    if (timeout.aborted) throw new Error("MiniMax did not answer in time. Try again.");
    throw new Error("Could not reach MiniMax. Check your connection.");
  }
  if (!response.ok) throw failure(response.status);
  const bytes = await readAudioBody(response, "MiniMax response");
  let data: unknown;
  try { data = JSON.parse(new TextDecoder().decode(bytes)); }
  catch { throw new Error("MiniMax returned an invalid response."); }
  const parsed = z.object({ base_resp: status }).safeParse(data);
  if (!parsed.success) throw new Error("MiniMax returned an invalid response.");
  if (parsed.data.base_resp.status_code !== 0) throw failure(parsed.data.base_resp.status_code);
  return data;
}

export async function verifyKey(key: string, region: MiniMaxRegion): Promise<VerifyResult> {
  try {
    await request("/v1/get_voice", key, region, { voice_type: "voice_cloning", page_size: 1 });
    return { ok: true };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "Could not verify the MiniMax API key." };
  }
}

export async function listVoices(key: string, region: MiniMaxRegion, search?: { query?: string; current?: string }): Promise<Voice[]> {
  const result = new Map<string, Voice>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = voices.safeParse(await request("/v1/get_voice", key, region, { voice_type: "all", page_size: 100, ...(cursor ? { cursor } : {}) }));
    if (!page.success) throw new Error("MiniMax returned an invalid voice list.");
    for (const item of [...page.data.system_voice ?? [], ...page.data.voice_cloning ?? [], ...page.data.voice_generation ?? []]) {
      const id = miniMaxVoiceId(region, item.voice_id);
      const description = Array.isArray(item.description) ? item.description.join(" ") : item.description;
      result.set(id, { id, label: item.voice_name || item.voice_id, ...(description ? { description } : {}) });
    }
    cursor = page.data.has_more ? page.data.next_cursor ?? undefined : undefined;
    if (page.data.has_more && (!cursor || seen.has(cursor) || seen.size >= 25)) throw new Error("MiniMax did not finish listing voices.");
    if (cursor) seen.add(cursor);
  } while (cursor);
  const query = search?.query?.trim().toLowerCase();
  return [...result.values()].filter((item) => !query || item.id === search?.current || `${item.label} ${item.id} ${item.description ?? ""}`.toLowerCase().includes(query));
}

export async function synthesize(text: string, voiceId: string, key: string, region: MiniMaxRegion, model = DEFAULT_MINIMAX_MODEL as string, signal?: AbortSignal, options: MiniMaxSynthesis = {}): Promise<Audio> {
  const response = synthesis.safeParse(await request("/v1/t2a_v2", key, region, {
    model, text, stream: false, output_format: "hex",
    voice_setting: { voice_id: voiceId, speed: options.speed ?? 1, vol: options.vol ?? 1, pitch: options.pitch ?? 0 },
    audio_setting: { format: "mp3", sample_rate: 32000, bitrate: 128000, channel: 1 },
  }, signal));
  if (!response.success) throw new Error("MiniMax returned invalid or empty audio.");
  const bytes = Buffer.from(response.data.data.audio, "hex");
  const id3 = bytes.length >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33;
  const frame = bytes.length >= 3 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0;
  if (!id3 && !frame) throw new Error("MiniMax returned invalid MP3 audio.");
  return { bytes, mime: "audio/mpeg" };
}
