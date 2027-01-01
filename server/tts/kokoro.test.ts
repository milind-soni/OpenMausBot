import { createServer, type Server } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { AppConfig } from "../config.ts";
import { FALLBACK_VOICES, formatKokoroVoice } from "./kokoro.ts";
import {
  describeVoice,
  listVoices,
  NoVoiceConfigured,
  providerConfigured,
  speak,
  voiceConfigured,
  voiceReady,
} from "./index.ts";

const WAV = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45]);

interface Seen {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

const seen: Seen[] = [];
let voicesResponse: { status: number; body: unknown } = {
  status: 200,
  body: { voices: ["af_heart", "am_michael", "bf_emma", "custom_narrator", "af_heart"] },
};
let speechStatus = 200;
let speechBody: Buffer | Record<string, unknown> = WAV;
let busyTimes = 0;
let server: Server;
let baseUrl = "";

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });

    if (req.url === "/v1/audio/voices") {
      res.writeHead(voicesResponse.status, { "content-type": "application/json" });
      res.end(JSON.stringify(voicesResponse.body));
      return;
    }
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "kokoro" }, { id: "tts-1" }] }));
      return;
    }
    if (req.url === "/v1/audio/speech") {
      if (busyTimes > 0) {
        busyTimes -= 1;
        res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
        res.end(JSON.stringify({ error: "server busy" }));
        return;
      }
      if (speechStatus >= 400) {
        res.writeHead(speechStatus, { "content-type": "application/json" });
        res.end(JSON.stringify(speechBody));
        return;
      }
      res.writeHead(200, { "content-type": "audio/wav" });
      res.end(Buffer.isBuffer(speechBody) ? speechBody : WAV);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP fixture");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(() => {
  seen.length = 0;
  voicesResponse = {
    status: 200,
    body: { voices: ["af_heart", "am_michael", "bf_emma", "custom_narrator", "af_heart"] },
  };
  speechStatus = 200;
  speechBody = WAV;
  busyTimes = 0;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const kokoroCfg = (extra: Partial<NonNullable<AppConfig["tts"]>> = {}): AppConfig => ({
  tts: { provider: "kokoro", ...extra },
});

describe("Kokoro (local server)", () => {
  it("formats standard Kokoro voice IDs cleanly and preserves custom names", () => {
    expect(formatKokoroVoice("af_heart")).toEqual({
      id: "af_heart",
      label: "Heart (US Female)",
      description: "Kokoro US Female voice",
    });
    expect(formatKokoroVoice("bm_george")).toEqual({
      id: "bm_george",
      label: "George (UK Male)",
      description: "Kokoro UK Male voice",
    });
    expect(formatKokoroVoice("jf_alpha")).toEqual({
      id: "jf_alpha",
      label: "Alpha (Japanese Female)",
      description: "Kokoro Japanese Female voice",
    });
    expect(formatKokoroVoice("af_heart", "Studio Heart")).toEqual({
      id: "af_heart",
      label: "Studio Heart",
      description: "Kokoro US Female voice",
    });
    expect(formatKokoroVoice("custom_narrator")).toEqual({
      id: "custom_narrator",
      label: "custom_narrator",
    });
  });

  it("is configured by kokoroUrl independently of Chatterbox baseUrl and model", () => {
    expect(providerConfigured(kokoroCfg({ baseUrl: "http://127.0.0.1:4123" }))).toBe(false);
    expect(providerConfigured(kokoroCfg({ kokoroUrl: baseUrl }))).toBe(true);
    expect(voiceConfigured(kokoroCfg({ kokoroUrl: baseUrl }))).toBe(false);
    expect(voiceConfigured(kokoroCfg({ kokoroUrl: baseUrl, voice: "af_heart" }))).toBe(true);
    expect(voiceReady(kokoroCfg({ kokoroUrl: baseUrl }), "af_heart")).toBe(true);
    expect(voiceReady(kokoroCfg({ voice: "af_heart" }), "af_heart")).toBe(false);
    expect(describeVoice(kokoroCfg({ baseUrl: "http://127.0.0.1:4123", model: "chatterbox-turbo", kokoroUrl: baseUrl, kokoroModel: "kokoro-v1", voice: "af_heart" }))).toEqual({
      configured: true,
      ready: true,
      voice: "af_heart",
      provider: "kokoro",
      baseUrl: "http://127.0.0.1:4123",
      kokoroUrl: baseUrl,
      model: "kokoro-v1",
    });
  });

  it("speaks with default kokoro model, accepts /v1 base URLs, and honors custom kokoroModel", async () => {
    const audio = await speak(kokoroCfg({ kokoroUrl: baseUrl, voice: "af_heart" }), "hello kokoro");
    expect(audio.mime).toBe("audio/wav");
    expect(Buffer.from(audio.bytes)).toEqual(WAV);
    const first = seen.at(-1)!;
    expect(first.method).toBe("POST");
    expect(first.url).toBe("/v1/audio/speech");
    expect(JSON.parse(first.body)).toEqual({
      model: "kokoro",
      input: "hello kokoro",
      voice: "af_heart",
      response_format: "wav",
    });

    await speak(kokoroCfg({ kokoroUrl: `${baseUrl}/v1`, kokoroModel: "kokoro-82m", voice: "af_heart" }), "hi", "bf_emma");
    const second = seen.at(-1)!;
    expect(second.url).toBe("/v1/audio/speech");
    expect(JSON.parse(second.body)).toMatchObject({ model: "kokoro-82m", voice: "bf_emma" });
  });

  it("retries when the Kokoro server responds 429 busy and surfaces refusals", async () => {
    busyTimes = 1;
    const audio = await speak(kokoroCfg({ kokoroUrl: baseUrl, voice: "af_heart" }), "queued");
    expect(Buffer.from(audio.bytes)).toEqual(WAV);
    expect(seen.filter((call) => call.url === "/v1/audio/speech")).toHaveLength(2);

    speechStatus = 400;
    speechBody = { detail: "voice not found" };
    const message = await speak(kokoroCfg({ kokoroUrl: baseUrl, voice: "missing" }), "hi").catch((e: Error) => e.message);
    expect(message).toContain("voice not found");
  });

  it("lists voices from /v1/audio/voices and falls back to built-in Kokoro voices without calling /v1/models", async () => {
    const voices = await listVoices(kokoroCfg({ kokoroUrl: baseUrl }));
    expect(voices).toEqual([
      { id: "af_heart", label: "Heart (US Female)", description: "Kokoro US Female voice" },
      { id: "am_michael", label: "Michael (US Male)", description: "Kokoro US Male voice" },
      { id: "bf_emma", label: "Emma (UK Female)", description: "Kokoro UK Female voice" },
      { id: "custom_narrator", label: "custom_narrator" },
    ]);
    expect(seen.some((call) => call.url === "/v1/models")).toBe(false);

    seen.length = 0;
    voicesResponse = { status: 404, body: { error: "not found" } };
    expect(await listVoices(kokoroCfg({ kokoroUrl: baseUrl }))).toEqual(FALLBACK_VOICES);
    expect(seen.some((call) => call.url === "/v1/models")).toBe(false);

    seen.length = 0;
    expect(await listVoices(kokoroCfg())).toEqual([]);
    expect(seen).toHaveLength(0);
  });

  it("names Kokoro clearly when unreachable or not configured", async () => {
    expect(() => speak(kokoroCfg(), "hi")).toThrow(NoVoiceConfigured);
    expect(() => speak(kokoroCfg(), "hi")).toThrow(
      "Add the address of your Kokoro server in Settings on the computer to turn on voice.",
    );
    expect(() => speak(kokoroCfg({ kokoroUrl: baseUrl }), "hi")).toThrow("Pick a voice in the agent profile.");

    const gone = createServer();
    await new Promise<void>((resolve) => gone.listen(0, "127.0.0.1", resolve));
    const port = (gone.address() as { port: number }).port;
    await new Promise<void>((resolve) => gone.close(() => resolve()));

    const message = await speak(kokoroCfg({ kokoroUrl: `http://127.0.0.1:${port}`, voice: "af_heart" }), "hi")
      .catch((e: Error) => e.message);
    expect(message).toMatch(/couldn't reach the Kokoro server/i);
  });
});
