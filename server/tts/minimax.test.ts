import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../config.ts";
import { nestedKeyStatus } from "../key-hint.ts";
import { describeVoice, listVoices, speak, verifyKey, voiceReady } from "./index.ts";

const config: AppConfig = { tts: { provider: "minimax", minimaxRegion: "cn", minimaxCnKey: "fixture-cn-key", minimaxKey: "fixture-global-key", voice: "minimax:cn:clone" } };
const status = { base_resp: { status_code: 0 } };
const audio = () => Response.json({ ...status, data: { audio: "494433" } });
afterEach(() => vi.unstubAllGlobals());

describe("MiniMax speech", () => {
  it("uses only the selected regional key and a tagged bot voice, preserving synthesis settings", async () => {
    const fetcher = vi.fn(async (_url: string, _options: RequestInit) => audio());
    vi.stubGlobal("fetch", fetcher);
    expect(describeVoice(config)).toMatchObject({ provider: "minimax", configured: true, ready: true, minimaxRegion: "cn", minimaxModel: "speech-2.8-hd" });
    const serialized = JSON.stringify([describeVoice(config), nestedKeyStatus(config)]);
    expect(serialized).not.toContain("fixture-cn-key");
    expect(serialized).not.toContain("fixture-global-key");
    const result = await speak({ tts: { ...config.tts, minimaxSynthesis: { speed: 0.96, vol: 1, pitch: 0 } } }, "你好(chuckle)", "minimax:cn:bot-clone");
    expect([...result.bytes]).toEqual([0x49, 0x44, 0x33]);
    expect(result.mime).toBe("audio/mpeg");
    const [url, request] = fetcher.mock.calls[0]!;
    expect(url).toBe("https://api.minimaxi.com/v1/t2a_v2");
    expect(request.redirect).toBe("error");
    expect(new Headers(request.headers).get("authorization")).toBe("Bearer fixture-cn-key");
    expect(JSON.parse(String(request.body))).toMatchObject({
      model: "speech-2.8-hd", text: "你好(chuckle)", stream: false, output_format: "hex",
      voice_setting: { voice_id: "bot-clone", speed: 0.96, vol: 1, pitch: 0 },
      audio_setting: { format: "mp3" },
    });
    await speak(config, "Hello", "foreign-provider-voice");
    expect(JSON.parse(String(fetcher.mock.calls[1]![1].body)).voice_setting.voice_id).toBe("clone");
    const global: AppConfig = { tts: { ...config.tts, minimaxRegion: "global", voice: "minimax:global:stock", minimaxModel: "speech-2.8-turbo" } };
    await speak(global, "Hello", "minimax:cn:wrong-region");
    expect(fetcher.mock.calls[2]![0]).toBe("https://api.minimax.io/v1/t2a_v2");
    expect(new Headers(fetcher.mock.calls[2]![1].headers).get("authorization")).toBe("Bearer fixture-global-key");
    expect(JSON.parse(String(fetcher.mock.calls[2]![1].body))).toMatchObject({ model: "speech-2.8-turbo", voice_setting: { voice_id: "stock" } });
    expect(voiceReady({ tts: { ...config.tts, minimaxRegion: "global" } }, "minimax:cn:clone")).toBe(false);
    expect(voiceReady({ tts: { provider: "minimax", minimaxCnKey: "other-region" } }, "minimax:global:stock")).toBe(false);
  });

  it("lists stock and custom voices with paging, and verifies the regional credentials", async () => {
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (body.voice_type === "voice_cloning") return Response.json({ ...status, voice_cloning: [] });
      return body.cursor ? Response.json({ ...status, voice_generation: [{ voice_id: "designed" }], has_more: false })
        : Response.json({ ...status, system_voice: [{ voice_id: "stock", voice_name: "Stock" }], voice_cloning: [{ voice_id: "clone" }], has_more: true, next_cursor: "next" });
    });
    vi.stubGlobal("fetch", fetcher);
    expect(await listVoices(config)).toEqual([{ id: "minimax:cn:stock", label: "Stock" }, { id: "minimax:cn:clone", label: "clone" }, { id: "minimax:cn:designed", label: "designed" }]);
    expect(await listVoices(config, undefined, { query: "designed" })).toEqual([{ id: "minimax:cn:designed", label: "designed" }]);
    expect(await verifyKey("minimax-cn", "fixture-cn-key")).toEqual({ ok: true });
    expect(fetcher.mock.calls.at(-1)![0]).toBe("https://api.minimaxi.com/v1/get_voice");
    expect(await verifyKey("minimax", "fixture-global-key")).toEqual({ ok: true });
    expect(fetcher.mock.calls.at(-1)![0]).toBe("https://api.minimax.io/v1/get_voice");
  });

  it("does not pass a MiniMax override to another speech provider", async () => {
    const fetcher = vi.fn(async (_url: string, _options: RequestInit) => new Response(new Uint8Array([0x49, 0x44, 0x33]), { headers: { "content-type": "audio/mpeg" } }));
    vi.stubGlobal("fetch", fetcher);
    await speak({ tts: { provider: "cartesia", cartesiaKey: "other-key", voice: "cartesia-voice" } }, "Hello", "minimax:cn:clone");
    expect(JSON.parse(String(fetcher.mock.calls[0]![1].body))).toMatchObject({ voice: "cartesia-voice" });
  });

  it.each([
    [401, { message: "fixture-cn-key" }, "rejected"],
    [429, { message: "private" }, "rate-limiting"],
    [200, { base_resp: { status_code: 1004, status_msg: "fixture-cn-key" } }, "rejected"],
    [200, { ...status, data: { audio: "xyz" } }, "invalid"],
    [200, { ...status, data: { audio: "" } }, "invalid"],
    [200, { ...status, data: { audio: "abcd" } }, "invalid"],
    [200, { data: { audio: "494433" } }, "invalid"],
  ])("handles status %s without exposing credentials", async (http, payload, error) => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(payload, { status: http })));
    await expect(speak(config, "private input")).rejects.toThrow(error);
    try { await speak(config, "private input"); } catch (failure) { expect(String(failure)).not.toContain("fixture-cn-key"); }
  });

  it("limits response size and handles cancellation", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(8 * 1024 * 1024 + 1))));
    await expect(speak(config, "hello")).rejects.toThrow(/larger than 8 MB/);
    vi.stubGlobal("fetch", vi.fn(async (_url: string, options: RequestInit) => { options.signal?.throwIfAborted(); return audio(); }));
    const controller = new AbortController(); controller.abort();
    await expect(speak(config, "hello", undefined, undefined, controller.signal)).rejects.toThrow("cancelled");
  });
});
