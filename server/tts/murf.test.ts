import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../config.ts";
import { nestedKeyStatus } from "../key-hint.ts";
import { mp3Bytes } from "../testing/audio-fixtures.ts";
import { mp3Seconds } from "./audio-length.ts";
import { describeVoice, listVoices, speak, verifyKey, voiceReady } from "./index.ts";
import { MURF_MAX_CHARS } from "./murf.ts";

const waits = vi.hoisted(() => ({ asked: [] as number[], hold: false }));
vi.mock("node:timers/promises", () => ({
  setTimeout: (ms: number, _value: unknown, { signal }: { signal: AbortSignal }) => {
    waits.asked.push(ms);
    if (!waits.hold) return Promise.resolve();
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  },
}));

const key = "ap2_fixture-murf-key";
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
const textOf = (init: RequestInit): string => JSON.parse(String(init.body)).text;
const busy = (status: number, after?: string) => new Response("", { status, headers: after === undefined ? {} : { "retry-after": after } });
afterEach(() => {
  vi.unstubAllGlobals();
  waits.asked = [];
  waits.hold = false;
});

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
      const sentence = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]), mp3Bytes(5)]);
      return audio(Buffer.concat([sentence, sentence]));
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

  it("lists the account's own clones first, then stock voices, and searches both by name, ID and language", async () => {
    const clone = { voiceId: "cln_abcdefgh_0123456789abcdef", displayName: "My Voice", tag: "narrator", createdAt: "2026-09-02T07:50:15.296Z" };
    const fetcher = stubFetch((url) => Response.json(url.endsWith("/cloned") ? [clone] : catalog));
    const mine = { id: clone.voiceId, label: "My Voice" };
    const natalie = { id: "en-US-natalie", label: "Natalie (F)", locale: "en-US", description: "English (US) · Young Adult" };
    const gordon = { id: "Gordon", label: "Gordon", description: "US & Canada" };
    expect(await listVoices(config)).toEqual([mine, natalie, gordon]);
    expect(fetcher.mock.calls.map(([url]) => url).sort()).toEqual([
      "https://api.murf.ai/v1/speech/voices/cloned", "https://api.murf.ai/v1/speech/voices?model=falcon-2.1",
    ]);
    for (const [, init] of fetcher.mock.calls) expect(new Headers(init.headers).get("api-key")).toBe(key);
    expect(await listVoices(config, undefined, { query: clone.voiceId })).toEqual([mine]);
    expect(await listVoices(config, undefined, { query: "narrator" })).toEqual([mine]);
    expect(await listVoices(config, undefined, { query: " hindi " })).toEqual([natalie]);
    expect(await listVoices(config, undefined, { query: "GORDON" })).toEqual([gordon]);
    expect(await listVoices(config, undefined, { query: "klingon" })).toEqual([]);
  });

  it.each([
    ["is not enabled", () => new Response("", { status: 403 })],
    ["is unreadable", () => new Response("<html>")],
    ["cannot be reached", () => Promise.reject(new TypeError("fetch failed"))],
  ])("still lists stock voices when the clone list %s", async (_case, cloned) => {
    stubFetch((url) => url.endsWith("/cloned") ? cloned() : Response.json(catalog));
    expect((await listVoices(config)).map((voice) => voice.id)).toEqual(["en-US-natalie", "Gordon"]);
  });

  it("leaves out only the voice it cannot read, and refuses a list it cannot read at all", async () => {
    const answer = (stock: unknown) => stubFetch((url) => Response.json(url.endsWith("/cloned") ? [] : stock));
    answer([{ voiceId: 5 }, { voiceId: "a", supportedLocales: { "fr-FR": null } }, null, ...catalog]);
    expect((await listVoices(config)).map((voice) => voice.id)).toEqual(["a", "en-US-natalie", "Gordon"]);
    answer([]);
    expect(await listVoices(config)).toEqual([]);
    for (const unreadable of [{ voices: [] }, [5]]) {
      answer(unreadable);
      await expect(listVoices(config)).rejects.toThrow("invalid voice list");
    }
  });

  it("checks the key against the voice list and keeps remote error details private", async () => {
    const fetcher = stubFetch(() => new Response(`Do not echo ${key}`, { status: 401 }));
    const checked = await verifyKey("murf", key);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["https://api.murf.ai/v1/speech/voices?model=falcon-2.1"]);
    expect(checked).toEqual({ ok: false, message: expect.stringContaining("Murf AI rejected the API key") });
    expect(JSON.stringify(checked)).not.toContain(key);
    fetcher.mockResolvedValueOnce(Response.json(catalog));
    expect(await verifyKey("murf", key)).toEqual({ ok: true });
  });

  it("refuses a key that cannot speak without asking Murf", async () => {
    const fetcher = stubFetch(() => Response.json(catalog));
    expect(await verifyKey("murf", "older-murf-key")).toEqual({ ok: false, message: expect.stringContaining("starts with ap2_") });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    [400, "Check your voice"], [401, "rejected the API key"], [402, "needs credits"], [403, "does not let this key do that"],
    [408, "unavailable right now"], [500, "unavailable right now"],
  ])("says what a %i means, once, without the remote body", async (status, words) => {
    const fetcher = stubFetch(() => new Response(`Do not echo ${key} or private transcript`, { status }));
    const error = await Promise.resolve(speak(config, "private transcript")).catch((failure: Error) => failure);
    expect((error as Error).message).toContain(words);
    expect((error as Error).message).not.toMatch(/Do not echo|private transcript/);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("never repeats a key that cannot be sent as a header", async () => {
    const fetcher = stubFetch(() => Response.json(catalog));
    const checked = await verifyKey("murf", "ap2_secret\nvalue");
    expect(checked).toEqual({ ok: false, message: expect.stringContaining("Murf AI rejected the API key") });
    expect(JSON.stringify(checked)).not.toContain("secret");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("takes a long Chinese clip but refuses audio past its cap, empty audio and anything that is not MP3", async () => {
    const fetcher = stubFetch(() => audio(new Uint8Array(32 * 1024 * 1024 + 1)));
    await expect(speak(config, "Hello")).rejects.toThrow(/larger than 32 MB/);
    const long = mp3Bytes(30_000);
    fetcher.mockResolvedValueOnce(audio(long));
    expect((await speak(config, "长")).bytes.byteLength).toBe(long.byteLength);
    fetcher.mockResolvedValueOnce(audio(new Uint8Array()));
    await expect(speak(config, "Hello")).rejects.toThrow("empty audio");
    fetcher.mockResolvedValueOnce(audio(new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0])));
    await expect(speak(config, "Hello")).rejects.toThrow("empty audio");
    fetcher.mockResolvedValueOnce(Response.json({ error: "not audio" }));
    await expect(speak(config, "Hello")).rejects.toThrow("unexpected audio format");
  });

  it.each([429, 503])("waits as long as a busy Murf asks after a %i, then speaks", async (status) => {
    const fetcher = stubFetch(() => audio(mp3));
    fetcher.mockResolvedValueOnce(busy(status, "1")).mockResolvedValueOnce(busy(status, "0"));
    expect(Array.from((await speak(config, "Hello")).bytes)).toEqual(Array.from(mp3));
    expect(fetcher.mock.calls.map(([, init]) => textOf(init))).toEqual(["Hello", "Hello", "Hello"]);
    expect(waits.asked).toHaveLength(2);
    expect(waits.asked[0]).toBeGreaterThanOrEqual(1000);
    expect(waits.asked[0]).toBeLessThanOrEqual(1250);
    expect(waits.asked[1]).toBeGreaterThanOrEqual(250);
  });

  it("gives up on a Murf that stays busy or asks for a long wait, and never retries a list", async () => {
    const fetcher = stubFetch(() => busy(429, "1"));
    await expect(speak(config, "Hello")).rejects.toThrow("rate-limiting");
    expect(fetcher).toHaveBeenCalledTimes(5);
    fetcher.mockClear().mockImplementation(async () => busy(503, "60"));
    await expect(speak(config, "Hello")).rejects.toThrow("unavailable right now");
    expect(fetcher).toHaveBeenCalledTimes(1);
    fetcher.mockClear();
    expect(await verifyKey("murf", key)).toMatchObject({ ok: false });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("stops waiting for a busy Murf when playback stops", async () => {
    waits.hold = true;
    const fetcher = stubFetch(() => busy(429, "1"));
    const controller = new AbortController();
    const speaking = speak(config, "Hello", undefined, undefined, controller.signal);
    await vi.waitFor(() => expect(waits.asked).toHaveLength(1));
    controller.abort();
    await expect(speaking).rejects.toThrow("Murf AI speech was cancelled");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("does not let a quoted path become Murf's phonetic spelling", async () => {
    const fetcher = stubFetch(() => audio(mp3));
    for (const [written, sent] of [
      ['Saved in "/tmp/" and “/docs/”.', "Saved in /tmp/ and /docs/."], ['Open ""/tmp/"" now.', "Open /tmp/ now."],
      ['Saved in "/tmp\nfiles/" now.', "Saved in /tmp\nfiles/ now."], ['Use "/" as the root.', "Use / as the root."],
      ['A 24"/36" monitor and/or "one".', 'A 24"/36" monitor and/or "one".'],
    ]) {
      await speak(config, written!);
      expect(textOf(fetcher.mock.lastCall![1])).toBe(sent);
    }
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
