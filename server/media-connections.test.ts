import { afterEach, expect, it, vi } from "vitest";

import type { AppConfig } from "./config.ts";
import { geminiAccount } from "./decider/accounts.ts";
import { connectionKey, connectionStatus, mediaKey } from "./media-connections.ts";
import * as tts from "./tts/index.ts";

afterEach(() => vi.unstubAllGlobals());

it("reads each connection's key from where it is saved, the Gemini key from voices before images", () => {
  const cfg = { openai: { key: " sk " }, openrouter: { key: "or" }, xai: { key: "x" }, modelgo: { key: "mg" }, tts: { geminiKey: "voice" }, imageGen: { geminiKey: "image" } };
  expect((["openai", "gemini", "openrouter", "xai", "modelgo"] as const).map((connection) => connectionKey(cfg, connection))).toEqual(["sk", "voice", "or", "x", "mg"]);
  expect(connectionKey({ tts: { geminiKey: " " }, imageGen: { geminiKey: "image" } }, "gemini")).toBe("image");
  expect(connectionKey({}, "openai")).toBe("");
});

it("uses a feature's own key before its connection's, and says which connections exist without the keys", () => {
  const cfg = { openai: { key: "connection-secret" }, own: "own-secret" };
  const source = { ownKey: (each: typeof cfg) => each.own, connection: "openai" as const };
  expect(mediaKey(cfg, source)).toBe("own-secret");
  expect(mediaKey({ ...cfg, own: " " }, source)).toBe("connection-secret");
  expect(mediaKey(cfg, {})).toBe("");
  expect(connectionStatus(cfg)).toEqual({ openai: true, gemini: false, openrouter: false, xai: false, modelgo: false });
});

it("speaks with Gemini on the key saved for images when none is saved for voices, and on the voice key when both are", async () => {
  const sent: Array<string | null> = [];
  vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
    sent.push(new Headers(init?.headers).get("x-goog-api-key"));
    return new Response("{}", { status: 500 });
  });
  const voice = { provider: "gemini", voice: "Kore" } as const;
  const imageOnly = { tts: voice, imageGen: { geminiKey: "image-key" } } as AppConfig;
  expect([tts.providerConfigured(imageOnly), tts.voiceReady(imageOnly), tts.voiceReady({ tts: voice } as AppConfig)]).toEqual([true, true, false]);
  await tts.speak(imageOnly, "hello").catch(() => undefined);
  await tts.speak({ ...imageOnly, tts: { ...voice, geminiKey: "voice-key" } } as AppConfig, "hello").catch(() => undefined);
  expect(sent).toEqual(["image-key", "voice-key"]);
  expect(geminiAccount(imageOnly)?.token).toBe("image-key");
});
