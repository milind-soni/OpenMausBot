import { afterEach, describe, expect, it, vi } from "vitest";
import { stripWorkspaceCredentialEnv, WORKSPACE_CREDENTIAL_ENV } from "../credential-env.ts";
import type { AppConfig } from "../config.ts";
import { AudioRefused } from "./audio-refused.ts";
import { ttsConfigSchema } from "./config.ts";
import { sttSavePatch, usableSttKey } from "./hearing-config.ts";
import { describeVoice } from "./index.ts";
import { apiRoot, DEFAULT_STT_MODEL, defaultSttModel, OPENAI_STT_MODEL, transcribe } from "./openai-compat-stt.ts";

describe("openai-compat-stt", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("round-trips long serialized key origins", () => {
    for (const host of [["a".repeat(63), "b".repeat(63), "c".repeat(63), "d".repeat(60)].join("."), "é.".repeat(400) + "example"]) {
      const sttBaseUrl = "https://" + host + "/v1";
      const origin = new URL(sttBaseUrl).origin;
      expect(origin.length).toBeGreaterThan(256);
      expect(ttsConfigSchema.parse(sttSavePatch(undefined, { sttBaseUrl, sttKey: "secret" })).sttKeyFor).toBe(origin);
    }
  });


  it("normalizes baseUrl with or without trailing slash and /v1", () => {
    expect(apiRoot("http://127.0.0.1:8000")).toBe("http://127.0.0.1:8000/v1");
    expect(apiRoot("http://127.0.0.1:8000/")).toBe("http://127.0.0.1:8000/v1");
    expect(apiRoot("http://127.0.0.1:8000/v1")).toBe("http://127.0.0.1:8000/v1");
    expect(apiRoot("http://127.0.0.1:8000/v1/")).toBe("http://127.0.0.1:8000/v1");
    expect(apiRoot("https://api.example.com/proxy/V1/")).toBe("https://api.example.com/proxy/V1");
  });

  it("defaults to gpt-transcribe on api.openai.com and whisper-1 elsewhere", () => {
    expect(defaultSttModel("https://api.openai.com")).toBe(OPENAI_STT_MODEL);
    expect(defaultSttModel("https://api.openai.com/v1")).toBe(OPENAI_STT_MODEL);
    expect(defaultSttModel("https://API.OPENAI.COM./v1/")).toBe(OPENAI_STT_MODEL);
    expect(defaultSttModel("http://127.0.0.1:8000/v1")).toBe(DEFAULT_STT_MODEL);
    expect(defaultSttModel("https://api.openai.com.example.com/v1")).toBe(DEFAULT_STT_MODEL);
    expect(defaultSttModel("https://not-api.openai.com/v1")).toBe(DEFAULT_STT_MODEL);
    expect(defaultSttModel("not-a-url")).toBe(DEFAULT_STT_MODEL);
  });

  it("uses gpt-transcribe and languages[] by default on api.openai.com, while respecting explicit models", async () => {
    const seen: Array<{ url: string; model: unknown; language: unknown; languages: unknown[] }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const form = init.body as FormData;
      seen.push({
        url,
        model: form.get("model"),
        language: form.get("language"),
        languages: form.getAll("languages[]"),
      });
      return new Response(JSON.stringify({ text: "bonjour" }), { status: 200 });
    }));

    await transcribe(new Uint8Array([1, 2]), "audio/ogg", {
      baseUrl: "https://api.openai.com/v1",
      key: "sk-openai-test",
      language: "fr",
    });
    await transcribe(new Uint8Array([1, 2]), "audio/ogg", {
      baseUrl: "https://api.openai.com/v1",
      model: "whisper-1",
      key: "sk-openai-test",
      language: "fr",
    });
    await transcribe(new Uint8Array([1, 2]), "audio/ogg", {
      baseUrl: "https://proxy.example.com/v1",
      model: "gpt-transcribe-2026-10-01",
      language: "es",
    });

    expect(seen).toEqual([
      { url: "https://api.openai.com/v1/audio/transcriptions", model: OPENAI_STT_MODEL, language: null, languages: ["fr"] },
      { url: "https://api.openai.com/v1/audio/transcriptions", model: "whisper-1", language: "fr", languages: [] },
      { url: "https://proxy.example.com/v1/audio/transcriptions", model: "gpt-transcribe-2026-10-01", language: null, languages: ["es"] },
    ]);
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
    const authErr = await transcribe(new Uint8Array([1]), "audio/wav", { baseUrl: "http://127.0.0.1:8000", key: "sk-12345" }).then(() => null, (e: unknown) => e);
    expect(authErr).toBeInstanceOf(Error);
    const authMsg = (authErr as Error).message;
    expect(authMsg).toMatch(/rejected the API key/);
    expect(authMsg).not.toContain("leaked-key-sk-12345");
    expect(authMsg).not.toContain("sk-12345");

    vi.stubGlobal("fetch", vi.fn(async () => new Response("leaked-transcript", { status: 500 })));
    const serverErr = await transcribe(new Uint8Array([1]), "audio/wav", { baseUrl: "http://127.0.0.1:8000", key: "sk-12345" }).then(() => null, (e: unknown) => e);
    expect(serverErr).toBeInstanceOf(Error);
    const serverMsg = (serverErr as Error).message;
    expect(serverMsg).toMatch(/unavailable right now/);
    expect(serverMsg).not.toContain("leaked-transcript");
    expect(serverMsg).not.toContain("sk-12345");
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

  it("binds sttKey to its server origin, invalidates on origin change, and keeps same-origin edits", () => {
    const onA = { sttBaseUrl: "https://a.example.com/v1", sttKey: "secret-a", sttKeyFor: "https://a.example.com" };
    expect(sttSavePatch(undefined, { sttBaseUrl: "https://a.example.com/v1", sttKey: "secret-a" }))
      .toEqual({ sttBaseUrl: "https://a.example.com/v1", sttKey: "secret-a", sttKeyFor: "https://a.example.com" });
    // Same-origin path or model edit preserves the saved key.
    expect(sttSavePatch(onA, { sttBaseUrl: "https://a.example.com/v2", sttModel: "moonshine" } as Partial<NonNullable<AppConfig["tts"]>>))
      .toEqual({ sttBaseUrl: "https://a.example.com/v2", sttModel: "moonshine" });
    expect(sttSavePatch(onA, { sttModel: "moonshine" } as Partial<NonNullable<AppConfig["tts"]>>)).toEqual({ sttModel: "moonshine" });
    // Changing origin without a new key clears sttKey and marks sttKeyFor="nowhere" so an env copy cannot revive it.
    const moved = sttSavePatch(onA, { sttBaseUrl: "https://b.example.com/v1" });
    expect(moved).toEqual({ sttBaseUrl: "https://b.example.com/v1", sttKey: "", sttKeyFor: "nowhere" });
    expect(usableSttKey({ ...onA, ...moved, sttKey: "stale-env-secret" })).toBeUndefined();
    expect(describeVoice({ tts: { ...onA, ...moved, sttKey: "stale-env-secret" } } as AppConfig).sttKeyConfigured).toBeUndefined();
    // Never accepts client-supplied sttKeyFor.
    expect(sttSavePatch(onA, { sttBaseUrl: "https://b.example.com/v1", sttKeyFor: "https://b.example.com" }))
      .toEqual({ sttBaseUrl: "https://b.example.com/v1", sttKey: "", sttKeyFor: "nowhere" });
    // Saving a key without a URL is rejected.
    expect(() => sttSavePatch(undefined, { sttKey: "orphan" })).toThrow();
  });

  it("keeps an environment-provided OMB_STT_API_KEY on the first address save while keeping cleared origins invalidated", () => {
    const envOnly = { sttKey: "env-stt-secret" };
    const firstAddress = sttSavePatch(envOnly, { sttBaseUrl: "https://a.example.com/v1" });
    expect(firstAddress).toEqual({ sttBaseUrl: "https://a.example.com/v1" });
    const afterFirst = { ...envOnly, ...firstAddress };
    expect(usableSttKey(afterFirst)).toBe("env-stt-secret");
    expect(describeVoice({ tts: afterFirst } as AppConfig).sttKeyConfigured).toBe(true);

    // Clearing the address still writes sttKeyFor="nowhere", and setting a new address afterwards does not revive the old key.
    const cleared = sttSavePatch(afterFirst, { sttBaseUrl: "" });
    expect(cleared).toEqual({ sttBaseUrl: "", sttKey: "", sttKeyFor: "nowhere" });
    const afterClear = { ...afterFirst, ...cleared };
    const secondAddress = sttSavePatch(afterClear, { sttBaseUrl: "https://b.example.com/v1" });
    expect(secondAddress).toEqual({ sttBaseUrl: "https://b.example.com/v1" });
    const afterRestart = { ...afterClear, ...secondAddress, sttKey: "env-stt-secret" };
    expect(usableSttKey(afterRestart)).toBeUndefined();
    expect(describeVoice({ tts: afterRestart } as AppConfig).sttKeyConfigured).toBeUndefined();
  });

  it("strips OMB_STT_API_KEY from child agent environments", () => {
    expect(WORKSPACE_CREDENTIAL_ENV).toContain("OMB_STT_API_KEY");
    const env: Record<string, string | undefined> = { OMB_STT_API_KEY: "secret", PATH: "/usr/bin" };
    stripWorkspaceCredentialEnv(env);
    expect(env.OMB_STT_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin");
  });
});
