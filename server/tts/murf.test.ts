import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../config.ts";
import { nestedKeyStatus } from "../key-hint.ts";
import { mp3Bytes } from "../testing/audio-fixtures.ts";
import { mp3Seconds } from "./audio-length.ts";
import { describeVoice, listVoices, speak, verifyKey, voiceReady } from "./index.ts";
import { MURF_MAX_CHARS } from "./murf.ts";

const key = "fixture-murf-key";
const config: AppConfig = { tts: { provider: "murf", murfKey: key, fishKey: "fish-only", voice: "workspace-voice" } };
const mp3 = new Uint8Array([0x49, 0x44, 0x33]);
const catalog = [
  { voiceId: "en-US-natalie", displayName: "Natalie (F)", locale: "en-US", description: "Young Adult",
    supportedLocales: { "en-US": { detail: "English (US)", availableStyles: ["Conversational"] }, "hi-IN": { detail: "Hindi (India)" } } },
  { voiceId: "Gordon", displayName: null, accent: "US & Canada" },
  { displayName: "No id" },
];
const stubFetch = (answer: (url: string, init: RequestInit) => Response | Promise<Response>) => {
  const fetcher = vi.fn(async (url: string, init: RequestInit) => answer(url, init));
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
};
const audio = (bytes: Uint8Array) => new Response(new Uint8Array(bytes), { headers: { "content-type": "audio/mpeg" } });
afterEach(() => vi.unstubAllGlobals());

describe("Murf speech", () => {
  it("sends the bot's voice to the streaming endpoint and returns MP3", async () => {
    const fetcher = stubFetch(() => audio(mp3));
    expect(describeVoice(config)).toMatchObject({ configured: true, ready: true, provider: "murf", voice: "workspace-voice" });
    expect(JSON.stringify([describeVoice(config), nestedKeyStatus(config).murfTtsKey])).not.toContain(key);
    expect(nestedKeyStatus(config).murfTtsKey).toEqual({ configured: true, last4: key.slice(-4) });
    const spoken = await speak(config, "Hello there", "bot-voice");
    expect(spoken.mime).toBe("audio/mpeg");
    expect(Array.from(spoken.bytes)).toEqual(Array.from(mp3));
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("https://global.api.murf.ai/v1/speech/stream");
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(new Headers(init.headers).get("api-key")).toBe(key);
    expect(new Headers(init.headers).has("accept")).toBe(false);
    expect(JSON.parse(String(init.body))).toEqual({
      model: "falcon-2.1", voiceId: "bot-voice", text: "Hello there", format: "MP3", channelType: "MONO", sampleRate: 24_000,
    });
    await speak(config, "Hello");
    expect(JSON.parse(String(fetcher.mock.calls[1]![1].body))).toMatchObject({ voiceId: "workspace-voice" });
  });

  it("needs its own key and a voice", () => {
    expect(voiceReady({ tts: { provider: "murf", fishKey: "fish-only" } }, "bot-voice")).toBe(false);
    expect(voiceReady({ tts: { provider: "murf", murfKey: key } })).toBe(false);
    expect(() => speak({ tts: { provider: "murf", voice: "v" } }, "Hello")).toThrow("Add a Murf AI key");
    expect(() => speak({ tts: { provider: "murf", murfKey: key } }, "Hello")).toThrow("Pick a voice");
  });

  it("speaks a text past Murf's limit as ordered requests joined into one clip of the right length", async () => {
    let active = 0;
    const fetcher = stubFetch(async () => {
      expect(++active).toBe(1);
      await Promise.resolve();
      active -= 1;
      return audio(Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]), mp3Bytes(10)]));
    });
    const text = Array.from({ length: 120 }, (_, i) => `Sentence number ${i} is here to be read aloud.`).join(" ").slice(0, 5000);
    const { bytes } = await speak(config, text);
    const sent = fetcher.mock.calls.map(([, init]) => JSON.parse(String(init.body)).text as string);
    expect(sent).toHaveLength(2);
    expect(sent.every((part) => part.length <= MURF_MAX_CHARS)).toBe(true);
    expect(sent[0]).toMatch(/aloud\.$/);
    expect(sent.join(" ")).toBe(text);
    expect(mp3Seconds(bytes)).toBeCloseTo((20 * 1152) / 44_100, 6);
  });

  it("lists voices and searches them by name, ID and any language they speak", async () => {
    const fetcher = stubFetch(() => Response.json(catalog));
    const natalie = { id: "en-US-natalie", label: "Natalie (F)", locale: "en-US", description: "English (US) · Young Adult" };
    const gordon = { id: "Gordon", label: "Gordon", description: "US & Canada" };
    expect(await listVoices(config)).toEqual([natalie, gordon]);
    expect(await listVoices(config, undefined, { query: " hindi " })).toEqual([natalie]);
    expect(await listVoices(config, undefined, { query: "GORDON" })).toEqual([gordon]);
    expect(await listVoices(config, undefined, { query: "klingon" })).toEqual([]);
    for (const [url, init] of fetcher.mock.calls) {
      expect(url).toBe("https://api.murf.ai/v1/speech/voices?model=falcon-2.1");
      expect(new Headers(init.headers).get("api-key")).toBe(key);
    }
    fetcher.mockResolvedValueOnce(Response.json({ voices: [] }));
    await expect(listVoices(config)).rejects.toThrow("invalid voice list");
  });

  it("checks the key against the voice list and keeps remote error details private", async () => {
    const fetcher = stubFetch(() => new Response(`Do not echo ${key}`, { status: 403 }));
    const checked = await verifyKey("murf", key);
    expect(checked).toEqual({ ok: false, message: expect.stringContaining("Murf AI rejected the API key") });
    expect(JSON.stringify(checked)).not.toContain(key);
    await expect(speak(config, "private transcript")).rejects.toThrow("Murf AI rejected the API key");
    fetcher.mockResolvedValueOnce(new Response("", { status: 402 }));
    await expect(speak(config, "Hello")).rejects.toThrow("needs credits");
    fetcher.mockResolvedValueOnce(new Response("", { status: 429 }));
    await expect(speak(config, "Hello")).rejects.toThrow("rate-limiting");
    fetcher.mockResolvedValueOnce(Response.json(catalog));
    expect(await verifyKey("murf", key)).toEqual({ ok: true });
  });

  it("never repeats a key that cannot be sent as a header", async () => {
    const fetcher = stubFetch(() => Response.json(catalog));
    const checked = await verifyKey("murf", "secret\nvalue");
    expect(checked).toEqual({ ok: false, message: expect.stringContaining("Murf AI rejected the API key") });
    expect(JSON.stringify(checked)).not.toContain("secret");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("refuses audio past the shared speech cap, empty audio and anything that is not MP3", async () => {
    const fetcher = stubFetch(() => audio(new Uint8Array(8 * 1024 * 1024 + 1)));
    await expect(speak(config, "Hello")).rejects.toThrow(/larger than 8 MB/);
    fetcher.mockResolvedValueOnce(audio(new Uint8Array()));
    await expect(speak(config, "Hello")).rejects.toThrow("empty audio");
    fetcher.mockResolvedValueOnce(Response.json({ error: "not audio" }));
    await expect(speak(config, "Hello")).rejects.toThrow("unexpected audio format");
  });

  it("cancels synthesis when playback stops", async () => {
    stubFetch((_url, init) => new Promise((_, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    }));
    const controller = new AbortController();
    const speaking = speak(config, "Hello", undefined, undefined, controller.signal);
    controller.abort();
    await expect(speaking).rejects.toThrow("Murf AI speech was cancelled");
  });

  it("explains a connection lost or a playback stopped while the audio is arriving", async () => {
    const controller = new AbortController();
    const broken = (fail: () => void) => new Response(new ReadableStream({
      start: (stream) => stream.enqueue(mp3),
      pull: (stream) => { fail(); stream.error(new TypeError("terminated")); },
    }, { highWaterMark: 0 }));
    const fetcher = stubFetch(() => broken(() => {}));
    await expect(speak(config, "Hello")).rejects.toThrow("Could not reach Murf AI");
    fetcher.mockResolvedValueOnce(broken(() => controller.abort()));
    await expect(speak(config, "Hello", undefined, undefined, controller.signal)).rejects.toThrow("Murf AI speech was cancelled");
  });
});
