import { afterEach, describe, expect, it, vi } from "vitest";
import { stripWorkspaceCredentialEnv, WORKSPACE_CREDENTIAL_ENV } from "../credential-env.ts";
import type { AppConfig } from "../config.ts";
import { AudioRefused } from "./audio-refused.ts";
import { ttsConfigSchema } from "./config.ts";
import { describeVoice } from "./index.ts";
import { apiRoot, DEFAULT_STT_MODEL, transcribe } from "./openai-compat-stt.ts";

describe("openai-compat-stt", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("normalizes baseUrl with or without trailing slash and /v1", () => {
    expect(apiRoot("http://127.0.0.1:8000")).toBe("http://127.0.0.1:8000/v1");
    expect(apiRoot("http://127.0.0.1:8000/")).toBe("http://127.0.0.1:8000/v1");
    expect(apiRoot("http://127.0.0.1:8000/v1")).toBe("http://127.0.0.1:8000/v1");
    expect(apiRoot("http://127.0.0.1:8000/v1/")).toBe("http://127.0.0.1:8000/v1");
    expect(apiRoot("https://api.example.com/proxy/V1/")).toBe("https://api.example.com/proxy/V1");
  });

  it("posts multipart audio without Authorization when keyless and uses default model", async () => {
    const seen: Array<{ url: string; auth: string | null; model: unknown; language: unknown; format: unknown; filename: string | null }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const form = init.body as FormData;
      const file = form.get("file") as File | null;
      seen.push({
        url,
        auth: new Headers(init.headers).get("authorization"),
        model: form.get("model"),
        language: form.get("language"),
        format: form.get("response_format"),
        filename: file?.name ?? null,
      });
      return new Response(JSON.stringify({ text: "  hello world  " }), { status: 200 });
    }));

    const text = await transcribe(new Uint8Array([1, 2, 3]), "audio/wav", { baseUrl: "http://127.0.0.1:5124" });
    expect(text).toBe("hello world");
    expect(seen).toEqual([{
      url: "http://127.0.0.1:5124/v1/audio/transcriptions",
      auth: null,
      model: DEFAULT_STT_MODEL,
      language: null,
      format: "json",
      filename: "speech.wav",
    }]);
  });

  it("sends Bearer token, custom model, language hint, and speech.ogg filename when provided", async () => {
    const seen: Array<{ url: string; auth: string | null; model: unknown; language: unknown; filename: string | null }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const form = init.body as FormData;
      const file = form.get("file") as File | null;
      seen.push({
        url,
        auth: new Headers(init.headers).get("authorization"),
        model: form.get("model"),
        language: form.get("language"),
        filename: file?.name ?? null,
      });
      return new Response(JSON.stringify({ text: "bonjour" }), { status: 200 });
    }));

    const text = await transcribe(new Uint8Array([4, 5]), "audio/ogg", {
      baseUrl: "https://stt.example.com/v1/",
      model: "whisper-large-v3-turbo",
      key: "secret-stt-token",
      language: "fr",
    });
    expect(text).toBe("bonjour");
    expect(seen).toEqual([{
      url: "https://stt.example.com/v1/audio/transcriptions",
      auth: "Bearer secret-stt-token",
      model: "whisper-large-v3-turbo",
      language: "fr",
      filename: "speech.ogg",
    }]);
  });

  it("throws AudioRefused on 400, 415, and 422 so hearing() can fall back from Ogg to WAV", async () => {
    for (const status of [400, 415, 422]) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "secret-leak" }), { status })));
      await expect(transcribe(new Uint8Array([1]), "audio/ogg", { baseUrl: "http://127.0.0.1:8000" })).rejects.toBeInstanceOf(AudioRefused);
    }
  });

  it("does not echo remote error bodies on auth or server failures", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("leaked-key-sk-12345", { status: 401 })));
    await expect(transcribe(new Uint8Array([1]), "audio/wav", { baseUrl: "http://127.0.0.1:8000", key: "sk-12345" }))
      .rejects.toThrow(/rejected the API key/);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("leaked-transcript", { status: 500 })));
    await expect(transcribe(new Uint8Array([1]), "audio/wav", { baseUrl: "http://127.0.0.1:8000" }))
      .rejects.toThrow(/unavailable right now/);
  });

  it("reports connection failure on network error or invalid JSON", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("ECONNREFUSED"); }));
    await expect(transcribe(new Uint8Array([1]), "audio/wav", { baseUrl: "http://127.0.0.1:8000" }))
      .rejects.toMatchObject({ errorKey: "serverError.voice.openaiCompatTranscribeConnection" });

    vi.stubGlobal("fetch", vi.fn(async () => new Response("not-json", { status: 200 })));
    await expect(transcribe(new Uint8Array([1]), "audio/wav", { baseUrl: "http://127.0.0.1:8000" }))
      .rejects.toMatchObject({ errorKey: "serverError.voice.openaiCompatTranscribeConnection" });
  });

  it("rejects oversized transcription responses", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("x".repeat(300 * 1024), { status: 200 })));
    await expect(transcribe(new Uint8Array([1]), "audio/wav", { baseUrl: "http://127.0.0.1:8000" }))
      .rejects.toThrow(/too large/);
  });
});

describe("openai-compat STT config hygiene", () => {
  it("validates sttBaseUrl, sttModel, sttKey, and hearWith=openaiCompat", () => {
    const parsed = ttsConfigSchema.parse({
      hearWith: "openaiCompat",
      hearLanguage: "en",
      sttBaseUrl: "http://127.0.0.1:5124/v1",
      sttModel: "moonshine-medium",
      sttKey: "sk-test",
    });
    expect(parsed.hearWith).toBe("openaiCompat");
    expect(parsed.sttBaseUrl).toBe("http://127.0.0.1:5124/v1");
    expect(parsed.sttModel).toBe("moonshine-medium");
    expect(ttsConfigSchema.safeParse({ sttBaseUrl: "ftp://bad" }).success).toBe(false);
  });

  it("never echoes sttKey in describeVoice()", () => {
    const status = describeVoice({
      tts: {
        hearWith: "openaiCompat",
        hearLanguage: "en",
        sttBaseUrl: "http://127.0.0.1:5124",
        sttModel: "whisper-1",
        sttKey: "super-secret-stt-key",
      },
    } as AppConfig);
    expect(status.hearWith).toBe("openaiCompat");
    expect(status.sttBaseUrl).toBe("http://127.0.0.1:5124");
    expect(status.sttModel).toBe("whisper-1");
    expect(status.sttKeyConfigured).toBe(true);
    expect(JSON.stringify(status)).not.toContain("super-secret-stt-key");
  });

  it("strips OMB_STT_API_KEY from child agent environments", () => {
    expect(WORKSPACE_CREDENTIAL_ENV).toContain("OMB_STT_API_KEY");
    const env: Record<string, string | undefined> = { OMB_STT_API_KEY: "secret", PATH: "/usr/bin" };
    stripWorkspaceCredentialEnv(env);
    expect(env.OMB_STT_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin");
  });
});
