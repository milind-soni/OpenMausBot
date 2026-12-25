import { describe, expect, it } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import { createConfigRoutes, type ConfigRouteDeps } from "./config.ts";

const desktop: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
// With the desktop's token the companion's phone is a verified device; the standalone companion only marks its requests.
const viaDesktop = { auth: { ...desktop, companionDevice: "phone-1" }, headers: { "x-openmausbot-companion": "1", "x-openmausbot-companion-device": "phone-1" } };
const standalone = { auth: desktop, headers: { "x-openmausbot-companion": "1", "x-openmausbot-companion-device": "phone-1" } };

async function put(from: { auth: RequestAuth; headers: Record<string, string> }, body: unknown, method = "PUT") {
  const replies: Array<{ status: number; body: unknown }> = [];
  // A busy provider config answers 409 only after the phone guard, so a 409 means the guard let it through.
  const route = createConfigRoutes({ hostedModels: false, providerConfigBusy: { get: () => true } } as unknown as ConfigRouteDeps);
  await route({
    req: { headers: from.headers }, res: {}, url: new URL("http://host/api/config"), path: "/api/config", method, auth: from.auth,
    json: (_res: unknown, status: number, reply: unknown) => { replies.push({ status, body: reply }); },
    readBody: async () => body,
  } as unknown as Parameters<typeof route>[0]);
  return replies[0];
}

const SENTENCE = "From a phone, only API keys, your profile photo, About me, privacy, Hindsight, optional features and the image and video models can be changed. Change other settings on your computer.";

describe.each([["through the desktop app", viaDesktop], ["through the standalone companion", standalone]])("config writes from a paired phone %s", (_name, phone) => {
  it.each<Record<string, unknown>>([
    { mistral: { key: "k" } },
    { openai: { key: "" } },
    { anthropic: { key: "k", everyClaudeBot: false } },
    { deepseek: { key: "k" } },
    { minimax: { key: "k" } },
    { minimax: { key: "" } },
    { opencodeGo: { apiKey: "k" } },
    { opencodeGo: { apiKey: "" } },
    // The phone's custom server: a new key at the saved address, or an https address with the key that goes there.
    { openaiCompat: { key: "k" } },
    { openaiCompat: { key: "" } },
    { openaiCompat: { key: "k", url: "https://llm.example.com/v1" } },
    { openaiCompat: { key: "k", url: "https://llm.example.com/v1", model: "big-model" } },
  ])("lets a key-only patch past the guard: %j", async (body) => {
    expect((await put(phone, body))?.status).toBe(409);
  });

  it.each<Record<string, unknown>>([
    { signIn: { admins: ["a@b.c"] } },
    // The browser proxy only without a password (F9), so no secret travels.
    { browserEngine: { egress: { proxy: "socks5://user:pass@127.0.0.1:1080" } } },
    // A saved key never follows an address a phone chose, and no plain-http address on the computer's network.
    { openaiCompat: { url: "https://evil.test/v1" } },
    { openaiCompat: { key: "", url: "https://evil.test/v1" } },
    { openaiCompat: { key: "  ", url: "https://evil.test/v1" } },
    { openaiCompat: { key: "k", url: "http://192.168.1.10/v1" } },
    { openaiCompat: { key: "k", url: "https://user:pass@evil.test/v1" } },
    { openaiCompat: { key: "k", url: "https://evil.test/v1?x=1" } },
    { openaiCompat: { key: "k", provider: "fireworks" } },
    { openaiCompat: { key: "k", customHeaders: {} } },
    { openai: { key: "k", url: "http://evil.test/v1" } },
    { openai: { key: "k", url: "https://evil.test/v1" } },
    { deepseek: { key: "k", url: "https://evil.test" } },
    { minimax: { key: "k", url: "https://evil.test" } },
    { opencodeGo: { key: "k" } },
    { opencodeGo: { apiKey: "k", providerKeys: { OPENAI_API_KEY: "x" } } },
    { mistral: { key: "k", everyClaudeBot: true } },
    { mistral: { key: 5 } },
    { mistral: { key: "k" }, signIn: { admins: [] } },
    { mistral: "k" },
    { toString: { key: "k" } },
    { anthropic: { everyClaudeBot: true } },
    {},
  ])("refuses anything else: %j", async (body) => {
    expect(await put(phone, body)).toEqual({ status: 403, body: { error: SENTENCE } });
    expect(await put(phone, body, "PATCH")).toEqual({ status: 403, body: { error: SENTENCE } });
  });

  it("lets an unauthenticated browser proxy past the guard", async () => {
    expect((await put(phone, { browserEngine: { egress: { proxy: "socks5://127.0.0.1:1080" } } }))?.status).toBe(409);
  });
});

it("leaves the desktop's own write alone", async () => {
  const own = { auth: desktop, headers: {} };
  expect(await put(own, {})).toEqual({ status: 400, body: { error: "nothing to save" } });
  expect((await put(own, { signIn: { admins: [] } }))?.status).toBe(409);
});

describe.each([["through the desktop app", viaDesktop], ["through the standalone companion", standalone]])("profile photo and About me writes from a paired phone %s", (_name, phone) => {
  it.each(["PUT", "PATCH"])("lets the owner's photo and About me past the guard (%s)", async (method) => {
    for (const profile of [{ avatarUrl: "/api/attachments/photo.png" }, { avatarUrl: "" }, { aboutMe: "I work nights." }, { aboutMe: "" }]) {
      expect((await put(phone, { profile }, method))?.status).toBe(409);
    }
  });

  it.each<Record<string, unknown>>([
    { profile: { avatarUrl: "/api/attachments/photo.png", name: "Someone else" } },
    { profile: { aboutMe: "x", email: "someone@example.com" } },
    { profile: { name: "Someone else" } },
    { profile: {} },
    { profile: { aboutMe: 5 } },
    { profile: { avatarUrl: 5 } },
    { profile: "x" },
    { profile: { avatarUrl: "/api/attachments/photo.png" }, signIn: { admins: [] } },
    { profile: { avatarUrl: "/api/attachments/photo.png" }, mistral: { key: "k" } },
  ])("refuses any other profile change: %j", async (body) => {
    expect(await put(phone, body, "PATCH")).toEqual({ status: 403, body: { error: SENTENCE } });
  });
});

describe.each([["through the desktop app", viaDesktop], ["through the standalone companion", standalone]])("privacy and feature switches from a paired phone %s", (_name, phone) => {
  it.each<Record<string, unknown>>([
    { privacy: { offTheGrid: true } },
    { privacy: { usageData: false, dailyCheckin: true } },
    { features: { suggestedReplies: false } },
    { features: { skillBurger: true, threadTabs: false, skillsLibrary: true, promotions: false } },
    { privacy: { offTheGrid: false }, features: { threadTabs: true } },
  ])("lets a switch past the guard: %j", async (body) => {
    expect((await put(phone, body))?.status).toBe(409);
  });

  it.each<Record<string, unknown>>([
    { privacy: {} },
    { privacy: { offTheGrid: "yes" } },
    { privacy: { offTheGridForcedBy: "env" } },
    { features: { pointAndAsk: true } },
    { features: { phonePush: false } },
    { features: { suggestedReplies: true }, signIn: { admins: [] } },
    { privacy: { usageData: true }, mistral: { key: "k" } },
    { privacy: true },
  ])("refuses any other switch or setting: %j", async (body) => {
    expect(await put(phone, body)).toEqual({ status: 403, body: { error: SENTENCE } });
  });
});

describe.each([["through the desktop app", viaDesktop], ["through the standalone companion", standalone]])("image and video models from a paired phone %s", (_name, phone) => {
  it.each<Record<string, unknown>>([
    { imageGen: { primary: { provider: "openai", model: "gpt-image-2" } } },
    { imageGen: { primary: null, provider: null, fallback: { provider: "custom", model: "m" }, maxPerTurn: 3, complexity: "low" } },
    { videoGen: { provider: "xai", model: "grok-imagine-video-1.5", maxPerTurn: 4, dailyUsd: 10 } },
    { videoGen: { provider: null, model: null } },
    { imageGen: { maxPerTurn: 2 }, videoGen: { dailyUsd: 5 } },
  ])("lets a model choice past the guard: %j", async (body) => {
    expect((await put(phone, body))?.status).toBe(409);
  });

  it.each<Record<string, unknown>>([
    { imageGen: { key: "k" } },
    { imageGen: { customUrl: "https://evil.test/v1" } },
    { imageGen: { customApiKey: "k" } },
    { imageGen: { primary: { provider: "custom", model: "m", url: "https://evil.test" } } },
    { imageGen: { primary: "openai" } },
    { imageGen: { provider: "custom" } },
    { imageGen: {} },
    { imageGen: "x" },
    { videoGen: { key: "k" } },
    { videoGen: [] },
    { videoGen: { dailyUsd: 5 }, mistral: { key: "k" } },
    { videoGen: { dailyUsd: 5 }, signIn: { admins: [] } },
  ])("refuses anything else: %j", async (body) => {
    expect(await put(phone, body, "PATCH")).toEqual({ status: 403, body: { error: SENTENCE } });
  });
});

describe.each([["through the desktop app", viaDesktop], ["through the standalone companion", standalone]])("Hindsight writes from a paired phone %s", (_name, phone) => {
  it.each<Record<string, unknown>>([
    { hindsight: { enabled: true } },
    { hindsight: { enabled: false } },
  ])("lets only the switch past the guard: %j", async (body) => {
    expect((await put(phone, body, "PATCH"))?.status).toBe(409);
  });

  it.each<Record<string, unknown>>([
    { hindsight: { key: "hsk_k" } },
    { hindsight: { key: "" } },
    { hindsight: { enabled: true, key: "hsk_k" } },
    { hindsight: {} },
    { hindsight: { enabled: "yes" } },
    { hindsight: { key: 5 } },
    { hindsight: { enabled: true, url: "https://evil.test" } },
    { hindsight: true },
    { hindsight: { enabled: true }, signIn: { admins: [] } },
    { hindsight: { enabled: true }, mistral: { key: "k" } },
  ])("refuses any other Hindsight change: %j", async (body) => {
    expect(await put(phone, body, "PATCH")).toEqual({ status: 403, body: { error: SENTENCE } });
  });
});
