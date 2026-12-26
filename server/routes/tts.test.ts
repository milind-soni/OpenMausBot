import { createServer, type Server } from "node:http";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../config.ts";
import { addHeldSecretScrubber } from "../redact.ts";
import { VOICE_FIRST_BLOCK_MAX_CHARS } from "../tts/speech-text.ts";
import { PASS } from "./table.ts";
import * as openai from "../tts/openai.ts";
import { createTtsRoutes, TRANSCRIBE_MAX_BYTES } from "./tts.ts";

async function call(method: string, path: string, body: unknown = {}, cfg = {} as AppConfig, req = {} as never) {
  const answers: Array<[number, unknown]> = [];
  const out = await createTtsRoutes({ config: () => cfg })({
    req, res: { on() {}, off() {}, writableEnded: false } as never, url: new URL(`http://x${path}`), path: new URL(`http://x${path}`).pathname, method,
    auth: { kind: "loopback", scopes: ["admin", "client"] },
    json: ((_res: unknown, status: number, value: unknown) => { answers.push([status, value]); }) as never, readBody: (async () => body) as never,
  });
  return { out, answers };
}

describe("voice routes", () => {
  it("leave every other path to the next route", async () => {
    expect((await call("GET", "/api/connectors/catalog")).out).toBe(PASS);
    expect((await call("DELETE", "/api/tts/voices")).out).toBe(PASS);
  });

  it("add a Voice Library voice only with an owner, a voice id and a name made of plain ids", async () => {
    for (const body of [{}, { publicOwnerId: "owner1", voiceId: "../voices", name: "x" }, { publicOwnerId: "owner1", voiceId: "v1", name: " " }]) {
      expect((await call("POST", "/api/tts/voices/add", body)).answers).toEqual([[400, { error: "publicOwnerId, voiceId and name required" }]]);
    }
  });

  it("keeps the 413 and English refusal above the utterance ceiling", async () => {
    expect((await call("POST", "/api/tts/speak", { text: "a".repeat(501) })).answers).toEqual([[413, {
      error: "voice utterances are limited to 500 characters", errorKey: "serverError.voice.utteranceTooLong",
    }]]);
  });

  it("prepare a reply with a short first block, and never a held secret", async () => {
    const remove = addHeldSecretScrubber((text) => text.replaceAll("correct-horse-battery", "••••••"));
    try {
      const text = `I logged in with correct-horse-battery and then ${Array.from({ length: 30 }, (_, i) => `checked item ${i}`).join(", ")}. Done.`;
      const { answers } = await call("POST", "/api/tts/prepare", { text });
      const { utterances } = answers[0]![1] as { utterances: string[] };
      expect(utterances[0]!.length).toBeLessThanOrEqual(VOICE_FIRST_BLOCK_MAX_CHARS);
      expect(utterances.length).toBeGreaterThan(2);
      expect(utterances.join(" ")).not.toContain("correct-horse-battery");
    } finally {
      remove();
    }
  });

  it("speaks a line with held secrets masked, as prepare already does", async () => {
    const remove = addHeldSecretScrubber((text) => text.replaceAll("correct-horse-battery", "••••••"));
    const spoke = vi.spyOn(openai, "synthesize").mockResolvedValue({ mime: "audio/wav", bytes: Buffer.from("fake-wav") });
    try {
      const out: { status?: number; bytes?: Buffer } = {};
      const res = {
        writableEnded: false, on() {}, off() {},
        writeHead(status: number) { out.status = status; },
        end(bytes: Buffer) { out.bytes = bytes; res.writableEnded = true; },
      };
      await createTtsRoutes({ config: () => ({ openai: { key: "fixture-key" }, tts: { provider: "openai", voice: "marin" } } as AppConfig) })({
        req: {} as never, res: res as never, url: new URL("http://x/api/tts/speak"), path: "/api/tts/speak", method: "POST",
        auth: { kind: "loopback", scopes: ["admin", "client"] }, json: (() => {}) as never, readBody: (async () => ({ text: "Say correct-horse-battery out loud" })) as never,
      });
      expect(out.status).toBe(200);
      expect(spoke).toHaveBeenCalledWith("Say •••••• out loud", "marin", "fixture-key", expect.anything());
    } finally {
      spoke.mockRestore();
      remove();
    }
  });

  it("prepares configuration instructions without changing their literal names", async () => {
    const { answers } = await call("POST", "/api/tts/prepare", { text: "Set **API_KEY** and `API_URL` in my_config_file.json." });
    expect(answers[0]![0]).toBe(200);
    expect((answers[0]![1] as { utterances: string[] }).utterances).toEqual([
      "Set API_KEY and API_URL in my_config_file.json.",
    ]);
  });

  it("prepares image descriptions without speaking emphasis markers or changing identifiers", async () => {
    const { answers } = await call("POST", "/api/tts/prepare", { text: "See ![*diagram*](x.png) and ![API_KEY](key.png)." });
    expect(answers[0]![0]).toBe(200);
    expect((answers[0]![1] as { utterances: string[] }).utterances.join(" ")).toBe("See. (image: diagram) and. (image: API_KEY).");
  });

  it("list no voices, and say why, when no voice provider is set up", async () => {
    const { answers } = await call("GET", "/api/tts/voices?q=calm");
    expect(answers).toHaveLength(1);
    expect(answers[0]![0]).toBe(200);
    expect((answers[0]![1] as { voices: unknown[] }).voices).toEqual([]);
  });
});

describe("transcribe route", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  const withKey = { tts: { fishKey: "fish-key" } } as AppConfig;
  const upload = (bytes: Buffer, type = "audio/wav") =>
    Object.assign(Readable.from([bytes]), { headers: { "content-type": type, "content-length": String(bytes.byteLength) } }) as never;

  it("refuses anything but WAV audio", async () => {
    const { answers } = await call("POST", "/api/tts/transcribe", {}, withKey, upload(Buffer.from("x"), "application/json"));
    expect(answers).toEqual([[400, { error: "content-type must be audio/wav" }]]);
  });

  it("asks for a Fish Audio or ElevenLabs key when neither is saved", async () => {
    const { answers } = await call("POST", "/api/tts/transcribe", {}, {} as AppConfig, upload(Buffer.from("x")));
    expect(answers[0]![0]).toBe(409);
    expect((answers[0]![1] as { error: string }).error).toContain("Fish Audio or ElevenLabs key");
  });

  it("hears through ElevenLabs Scribe with the person's own key when no Fish key is saved", async () => {
    const seen: Array<{ url: string; key: string | null; model: unknown; file: unknown }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const form = init.body as FormData;
      seen.push({ url, key: new Headers(init.headers).get("xi-api-key"), model: form.get("model_id"), file: form.get("file") });
      return new Response(JSON.stringify({ text: " สวัสดีครับ ", language_code: "tha" }), { status: 200 });
    }));
    const { answers } = await call("POST", "/api/tts/transcribe", {}, { tts: { key: "el-own" } } as AppConfig, upload(Buffer.from("RIFF")));
    expect(answers).toEqual([[200, { text: "สวัสดีครับ" }]]);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toMatch(/\/v1\/speech-to-text$/);
    expect(seen[0]!.key).toBe("el-own");
    expect(seen[0]!.model).toBe("scribe_v2");
    expect(seen[0]!.file).toBeInstanceOf(Blob);
  });

  it("keeps Fish Audio first when both keys are saved", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ text: "from fish" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { answers } = await call("POST", "/api/tts/transcribe", {}, { tts: { fishKey: "fish-key", key: "el-own" } } as AppConfig, upload(Buffer.from("RIFF")));
    expect(answers).toEqual([[200, { text: "from fish" }]]);
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toContain("/v1/asr");
  });

  it("hears through Scribe in the chosen language when the person picked ElevenLabs, over Fish and DeepSeek", async () => {
    const seen: Array<{ url: string; language: unknown }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      seen.push({ url, language: (init.body as FormData).get("language_code") });
      return new Response(JSON.stringify({ text: "hola" }), { status: 200 });
    }));
    const cfg = {
      deepseek: { key: "ds-key" },
      tts: { provider: "deepseek", fishKey: "fish-key", key: "el-own", hearWith: "elevenlabs", hearLanguage: "es" },
    } as AppConfig;
    const { answers } = await call("POST", "/api/tts/transcribe", {}, cfg, upload(Buffer.from("RIFF")));
    expect(answers).toEqual([[200, { text: "hola" }]]);
    expect(seen).toEqual([{ url: expect.stringMatching(/\/v1\/speech-to-text$/), language: "es" }]);
  });

  it("lets Scribe detect the language when none is chosen, and sends no language when Scribe was not picked", async () => {
    const languages: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      languages.push((init.body as FormData).get("language_code"));
      return new Response(JSON.stringify({ text: "hi" }), { status: 200 });
    }));
    await call("POST", "/api/tts/transcribe", {}, { tts: { key: "el-own", hearWith: "elevenlabs", hearLanguage: "" } } as AppConfig, upload(Buffer.from("RIFF")));
    await call("POST", "/api/tts/transcribe", {}, { tts: { key: "el-own", hearLanguage: "es" } } as AppConfig, upload(Buffer.from("RIFF")));
    expect(languages).toEqual([null, null]);
  });

  it("asks Scribe to leave out filler words only when OMB_HEAR_NO_VERBATIM is 1", async () => {
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      sent.push((init.body as FormData).get("no_verbatim"));
      return new Response(JSON.stringify({ text: "hi" }), { status: 200 });
    }));
    const cfg = { tts: { key: "el-own" } } as AppConfig;
    vi.stubEnv("OMB_HEAR_NO_VERBATIM", undefined);
    await call("POST", "/api/tts/transcribe", {}, cfg, upload(Buffer.from("RIFF")));
    vi.stubEnv("OMB_HEAR_NO_VERBATIM", "0");
    await call("POST", "/api/tts/transcribe", {}, cfg, upload(Buffer.from("RIFF")));
    vi.stubEnv("OMB_HEAR_NO_VERBATIM", "1");
    await call("POST", "/api/tts/transcribe", {}, cfg, upload(Buffer.from("RIFF")));
    expect(sent).toEqual([null, null, "true"]);
  });

  it("sends Fish Audio nothing extra when OMB_HEAR_NO_VERBATIM is 1", async () => {
    const fields: string[][] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      fields.push([...(init.body as FormData).keys()]);
      return new Response(JSON.stringify({ text: "from fish" }), { status: 200 });
    }));
    await call("POST", "/api/tts/transcribe", {}, withKey, upload(Buffer.from("RIFF")));
    vi.stubEnv("OMB_HEAR_NO_VERBATIM", "1");
    await call("POST", "/api/tts/transcribe", {}, withKey, upload(Buffer.from("RIFF")));
    expect(fields[1]).toEqual(fields[0]);
    expect(fields[1]).not.toContain("no_verbatim");
  });

  it("keeps Fish Audio when ElevenLabs was picked but no own ElevenLabs key is saved", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ text: "from fish" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const cfg = { tts: { fishKey: "fish-key", hearWith: "elevenlabs" } } as AppConfig;
    const { answers } = await call("POST", "/api/tts/transcribe", {}, cfg, upload(Buffer.from("RIFF")));
    expect(answers).toEqual([[200, { text: "from fish" }]]);
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toContain("/v1/asr");
  });

  it("names the Speech to Text permission when ElevenLabs refuses the key", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ detail: { message: "missing_permissions" } }), { status: 401 })));
    const { answers } = await call("POST", "/api/tts/transcribe", {}, { tts: { key: "el-own" } } as AppConfig, upload(Buffer.from("RIFF")));
    expect(answers[0]![0]).toBe(502);
    expect((answers[0]![1] as { error: string }).error).toContain("Speech to Text permissions");
  });

  it("hears through DeepSeek alone while DeepSeek is the voice, even with a Fish key saved", async () => {
    const recording = Buffer.alloc(44 + 32_000);
    recording.write("RIFF", 0); recording.writeUInt32LE(36 + 32_000, 4); recording.write("WAVEfmt ", 8);
    recording.writeUInt32LE(16, 16); recording.writeUInt16LE(1, 20); recording.writeUInt16LE(1, 22);
    recording.writeUInt32LE(16_000, 24); recording.writeUInt32LE(32_000, 28); recording.writeUInt16LE(2, 32); recording.writeUInt16LE(16, 34);
    recording.write("data", 36); recording.writeUInt32LE(32_000, 40);
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ text: "from deepseek" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const cfg = { deepseek: { key: "ds-key" }, tts: { provider: "deepseek", fishKey: "fish-key" } } as AppConfig;
    const { answers } = await call("POST", "/api/tts/transcribe", {}, cfg, upload(recording));
    expect(answers).toEqual([[200, { text: "from deepseek" }]]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toMatch(/\/v1\/tools\/asr$/);
    expect(new Headers(fetchMock.mock.calls[0]![1].headers).get("authorization")).toBe("Bearer ds-key");
  });

  it("asks for a DeepSeek key, and tries no other provider, while DeepSeek is the voice without one", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const cfg = { tts: { provider: "deepseek", fishKey: "fish-key" } } as AppConfig;
    const { answers } = await call("POST", "/api/tts/transcribe", {}, cfg, upload(Buffer.from("RIFF")));
    expect(answers).toEqual([[409, { error: expect.stringContaining("DeepSeek API key"), errorKey: "serverError.voice.deepseekKeyRequired" }]]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses DeepSeek audio over its 8 MiB limit", async () => {
    const cfg = { deepseek: { key: "ds-key" }, tts: { provider: "deepseek" } } as AppConfig;
    const { answers } = await call("POST", "/api/tts/transcribe", {}, cfg, upload(Buffer.alloc(8 * 1024 * 1024 + 1)));
    expect(answers[0]![0]).toBe(413);
  });

  it("refuses audio over the cap", async () => {
    const { answers } = await call("POST", "/api/tts/transcribe", {}, withKey, upload(Buffer.alloc(TRANSCRIBE_MAX_BYTES + 1)));
    expect(answers[0]![0]).toBe(413);
  });

  it("returns the text Fish heard", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ text: "hi bot" }), { status: 200 })));
    const { answers } = await call("POST", "/api/tts/transcribe", {}, withKey, upload(Buffer.from("RIFF")));
    expect(answers).toEqual([[200, { text: "hi bot" }]]);
  });

  it("answers 502 with Fish's message when Fish fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: "nope" }), { status: 401 })));
    const { answers } = await call("POST", "/api/tts/transcribe", {}, withKey, upload(Buffer.from("RIFF")));
    expect(answers[0]![0]).toBe(502);
    expect((answers[0]![1] as { error: string }).error).toContain("rejected that API key");
  });
});

it("keeps the English network refusal and its translation fields", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
  try {
    const req = Object.assign(Readable.from([Buffer.from("RIFF")]), { headers: { "content-type": "audio/wav", "content-length": "4" } });
    const { answers } = await call("POST", "/api/tts/transcribe", {}, { tts: { fishKey: "fish-key" } } as AppConfig, req as never);
    expect(answers).toEqual([[502, {
      error: "Couldn't reach Fish Audio to hear you — check your connection.",
      errorKey: "serverError.voice.fishTranscribeConnection",
    }]]);
  } finally { vi.unstubAllGlobals(); }
});

it("keeps the English ElevenLabs network refusal and its translation fields", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
  try {
    const req = Object.assign(Readable.from([Buffer.from("RIFF")]), { headers: { "content-type": "audio/wav", "content-length": "4" } });
    const { answers } = await call("POST", "/api/tts/transcribe", {}, { tts: { key: "el-own" } } as AppConfig, req as never);
    expect(answers).toEqual([[502, {
      error: "Couldn't reach ElevenLabs to hear you — check your connection.",
      errorKey: "serverError.voice.elevenLabsTranscribeConnection",
    }]]);
  } finally { vi.unstubAllGlobals(); }
});

describe("speaking a reply through a one-clip-at-a-time local server", () => {
  const REPLY = [
    "Xin chào! Mình là trợ lý của bạn.",
    "Hôm nay mình sẽ giúp bạn tìm hiểu về trí tuệ nhân tạo, một lĩnh vực đang phát triển rất nhanh trên toàn thế giới.",
    "Học máy là nền tảng của hầu hết các hệ thống AI hiện đại.",
    "Bạn có muốn mình giải thích thêm không?",
  ].join(" ");
  let server: Server;
  let cfg: AppConfig;
  let active = 0;
  let waiting = 0;
  let blockUntilRelease = false;
  let releaseHold!: () => void;
  let holdGate: Promise<void> = Promise.resolve();
  const posts: string[] = [];
  const clipFor = (input: string) => {
    const head = Buffer.alloc(44);
    head.write("RIFF", 0);
    head.writeUInt32LE(0xffffffff, 4);
    head.write("WAVEfmt ", 8);
    head.writeUInt32LE(16, 16);
    head.writeUInt16LE(1, 20);
    head.writeUInt16LE(1, 22);
    head.writeUInt32LE(48000, 24);
    head.writeUInt32LE(96000, 28);
    head.writeUInt16LE(2, 32);
    head.writeUInt16LE(16, 34);
    head.write("data", 36);
    head.writeUInt32LE(0xffffffff, 40);
    return Buffer.concat([head, Buffer.from(input)]);
  };

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", async () => {
        posts.push(body);
        if (active + waiting >= 2) {
          res.writeHead(429, { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: { message: "server busy: queue full", code: 429 } }));
        }
        waiting += 1;
        while (active) await new Promise((r) => setTimeout(r, 5));
        waiting -= 1;
        active += 1;
        if (blockUntilRelease) await holdGate;
        else await new Promise((r) => setTimeout(r, 60));
        active -= 1;
        res.writeHead(200, { "content-type": "audio/wav" });
        res.end(clipFor(JSON.parse(body).input));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const { port } = server.address() as { port: number };
    cfg = { tts: { provider: "chatterbox", baseUrl: `http://127.0.0.1:${port}`, voice: "local-voice" } } as AppConfig;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  const speakRoute = async (text: string, closed?: Promise<void>) => {
    const out: { status?: number; headers?: Record<string, string>; bytes?: Buffer; json?: [number, unknown] } = {};
    const listeners: Array<() => void> = [];
    const res = {
      writableEnded: false,
      on(event: string, fn: () => void) { if (event === "close") listeners.push(fn); },
      off() {},
      writeHead(status: number, headers: Record<string, string>) { out.status = status; out.headers = headers; },
      end(bytes: Buffer) { out.bytes = bytes; res.writableEnded = true; },
    };
    void closed?.then(() => listeners.forEach((fn) => fn()));
    await createTtsRoutes({ config: () => cfg })({
      req: {} as never, res: res as never, url: new URL("http://x/api/tts/speak"), path: "/api/tts/speak", method: "POST",
      auth: { kind: "loopback", scopes: ["admin", "client"] },
      json: ((_res: unknown, status: number, value: unknown) => { out.json = [status, value]; }) as never,
      readBody: (async () => ({ text })) as never,
    });
    return out;
  };

  it("prepares the reply into several blocks with a voice ready", async () => {
    const { answers } = await call("POST", "/api/tts/prepare", { text: REPLY }, cfg);
    const body = answers[0]![1] as { ready: boolean; utterances: string[] };
    expect(body.ready).toBe(true);
    expect(body.utterances.length).toBeGreaterThanOrEqual(3);
  });

  it("speaks every block the renderer asks for at once, none refused", async () => {
    const { answers } = await call("POST", "/api/tts/prepare", { text: REPLY }, cfg);
    const blocks = (answers[0]![1] as { utterances: string[] }).utterances.slice(0, 3);
    const results = await Promise.all(blocks.map((block) => speakRoute(block)));
    for (const [i, result] of results.entries()) {
      expect(result.json).toBeUndefined();
      expect(result.status).toBe(200);
      expect(result.headers?.["content-type"]).toBe("audio/wav");
      expect(result.bytes).toEqual(clipFor(blocks[i]!));
    }
  });

  it("stops asking once the renderer hangs up", async () => {
    blockUntilRelease = true;
    holdGate = new Promise<void>((r) => { releaseHold = r; });
    const hold = Array.from({ length: 2 }, (_, i) => speakRoute(`giữ chỗ ${i}`));
  try {
    await vi.waitFor(() => expect(active + waiting).toBe(2));
    posts.length = 0;
    let hangUp!: () => void;
    const closed = new Promise<void>((r) => { hangUp = r; });
    const dropped = speakRoute("khối bị bỏ", closed);
    await vi.waitFor(() => expect(posts.length).toBeGreaterThanOrEqual(1));
    hangUp();
    const result = await dropped;
    const asked = posts.filter((p) => p.includes("khối bị bỏ")).length;
    await new Promise((r) => setTimeout(r, 300));
    expect(posts.filter((p) => p.includes("khối bị bỏ")).length).toBe(asked);
    expect(result.status).toBeUndefined();
    expect(result.json).toBeUndefined();
  } finally {
    blockUntilRelease = false;
    releaseHold();
    await Promise.all(hold);
  }
  });
});
function wav(seconds: number, rate = 16_000, bits = 16): Buffer {
  const data = Math.round(seconds * rate) * (bits / 8);
  const out = Buffer.alloc(44 + data);
  out.write("RIFF", 0);
  out.writeUInt32LE(36 + data, 4);
  out.write("WAVEfmt ", 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * (bits / 8), 28);
  out.writeUInt16LE(bits / 8, 32);
  out.writeUInt16LE(bits, 34);
  out.write("data", 36);
  out.writeUInt32LE(data, 40);
  return out;
}

describe("phone voice memos", () => {
  afterEach(() => vi.unstubAllGlobals());
  const config = () => ({ tts: { fishKey: "test" } } as AppConfig);
  const memo = async (data?: Buffer, provider = "fish", canTranscribeMemo = () => true, settings = config) => {
    const answers: Array<[number, unknown]> = [];
    const path = "/api/tts/voice-memo";
    await createTtsRoutes({ config: settings, canTranscribeMemo })({
      req: Object.assign(Readable.from(data ? [data] : []), { headers: { "content-type": "audio/wav" } }) as never,
      res: { setHeader() {}, on() {}, off() {}, writableEnded: false } as never,
      method: data ? "POST" : "GET", path, url: new URL(`http://x${path}?provider=${provider}`),
      auth: { kind: "loopback", companionDevice: "device", scopes: ["admin", "client"] },
      json: ((_res: unknown, status: number, value: unknown) => { answers.push([status, value]); }) as never,
      readBody: (async () => ({})) as never,
    });
    return answers[0];
  };

  it("discloses only the selected provider and limit, then returns editable text", async () => {
    const send = vi.fn(async () => new Response(JSON.stringify({ text: "hello" })));
    vi.stubGlobal("fetch", send);
    expect(await memo()).toEqual([200, { provider: "fish", maxBytes: TRANSCRIBE_MAX_BYTES }]);
    expect(send).not.toHaveBeenCalled();
    expect(await memo(wav(1))).toEqual([200, { text: "hello" }]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("refuses revoked, changed, malformed or oversized uploads before any provider call", async () => {
    const send = vi.fn();
    vi.stubGlobal("fetch", send);
    expect((await memo(undefined, "", () => false))?.[0]).toBe(403);
    expect((await memo(wav(1), ""))?.[0]).toBe(409);
    let active = true;
    expect((await memo(wav(1), "fish", () => { const was = active; active = false; return was; }))?.[0]).toBe(403);
    let first = true;
    expect((await memo(wav(1), "fish", () => true, () => {
      if (!first) return { tts: { key: "other" } } as AppConfig;
      first = false;
      return config();
    }))?.[0]).toBe(409);
    expect((await memo(Buffer.from("invalid")))?.[0]).toBe(400);
    expect((await memo(Buffer.alloc(TRANSCRIBE_MAX_BYTES + 1)))?.[0]).toBe(413);
    expect(send).not.toHaveBeenCalled();
  });
});
