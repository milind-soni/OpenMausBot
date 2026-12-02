import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createImageDailyCap } from "./image-daily-cap.ts";
import type { ImageCredentials } from "./image-generation.ts";
import { createMediaRouter, imageIntent, modelFamily, rankImages, rankVideos, VIDEO_GENERAL, type VideoRouteAsk } from "./media-router.ts";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";

import { createImageToolRoutes, generateImageForTurn, IMAGE_MESSAGES } from "./routes/image-tools.ts";
import { videoModels } from "./routes/media-models.ts";
import { createVideoToolRoutes, generateVideoForTurn, VIDEO_MESSAGES, type VideoToolDeps } from "./routes/video-tools.ts";
import { fakeModelgo } from "./testing/fake-modelgo.ts";
import { startFakeOpenRouterVideo, type FakeOpenRouterVideo } from "./testing/fake-openrouter-video.ts";
import { recordMediaCards } from "./testing/media-card-recorder.ts";
import { createVideoDailyCap } from "./video-daily-cap.ts";
import { createVideoProviders, type VideoCredentials } from "./video-generation.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const scratch = () => realpathSync(mkdtempSync(join(tmpdir(), "omb-media-router-")));
const OPENAI = { openai: { key: "sk-openai" } };
const GEMINI = { imageGen: { geminiKey: "AIza-gemini" } };
const OPENROUTER = { openrouter: { key: "sk-or-v1-secret" } };
const MODELGO = { modelgo: { key: "mg-secret" } };
const XAI = { xai: { key: "xai-secret" } };

let fakes: FakeOpenRouterVideo[] = [];
afterEach(async () => {
  await Promise.all(fakes.map((fake) => fake.stop()));
  fakes = [];
});

/** OpenRouter's and ModelGo's catalogs and APIs, Gemini's and OpenAI's image APIs (scripted by host), answered in process. */
const madeImage = (path: string) => new Response(JSON.stringify(path.endsWith(":generateContent")
  ? { candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: PNG.toString("base64") } }] } }] }
  : { data: [{ b64_json: PNG.toString("base64") }] }));

async function providers(imageAnswer: (host: string, path: string) => Response = (_host, path) => madeImage(path), videoSubmit?: () => Response) {
  const openrouter = await startFakeOpenRouterVideo();
  fakes.push(openrouter);
  const modelgo = fakeModelgo();
  const images: string[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname.endsWith("openrouter.ai") && videoSubmit && init?.method === "POST" && url.pathname === "/api/v1/videos") {
      openrouter.requests.push({ method: "POST", host: url.host, path: url.pathname, keyed: true, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return videoSubmit();
    }
    if (url.hostname.endsWith("openrouter.ai")) return url.pathname.startsWith("/api/v1/videos") ? openrouter.fetch(input, init) : new Response("{}", { status: 404 });
    if (url.hostname.endsWith("modelgo.ai") && !url.pathname.includes("/images")) return modelgo.fetch(input, init);
    const model = typeof init?.body === "string" ? (JSON.parse(init.body) as { model?: string }).model : (init?.body as FormData | undefined)?.get("model");
    images.push(`${url.hostname}${url.pathname}${model ? ` ${String(model)}` : ""}`);
    return imageAnswer(url.hostname, url.pathname);
  });
  const videoProviders = createVideoProviders(fetchImpl);
  return { openrouter, modelgo, fetchImpl, images, videoProviders, router: createMediaRouter({ providers: videoProviders, fetch: fetchImpl }) };
}

const slot = (provider: string, model: string) => ({ provider, model });
const choice = (provider: string, model: string) => ({ provider, providerName: provider, model, label: model });

describe("the image router", () => {
  it("reads what the prompt asks for", () => {
    expect(imageIntent('A poster that says "OPEN LATE"', 0)).toBe("text");
    expect(imageIntent("a logo for a bakery", 0)).toBe("text");
    expect(imageIntent("a dashboard UI for a bank", 0)).toBe("text");
    expect(imageIntent("a product shot of these sneakers on marble", 0)).toBe("likeness");
    expect(imageIntent("the same character, now on a beach", 0)).toBe("likeness");
    expect(imageIntent("put her on a boat", 1)).toBe("likeness");
    expect(imageIntent("a misty forest at dawn", 0)).toBe("general");
  });

  it("names one model on every provider by one family", () => {
    expect(modelFamily("google/gemini-3.1-flash-image")).toBe(modelFamily("gemini-3.1-flash-image"));
    expect(modelFamily("bytedance-seed/seedream-5-0-pro")).toBe(modelFamily("doubao-seedream-5.0-pro"));
    expect(modelFamily("google/veo-3.1-lite")).toBe(modelFamily("veo-3.1-lite"));
  });

  it("picks GPT Image 2 for words, Nano Banana Pro for likeness and Nano Banana 2 for the rest", async () => {
    const t = await providers();
    const cfg = { ...OPENAI, ...GEMINI };
    expect((await t.router.images(cfg, { prompt: 'a sign reading "Fresh bread"', references: 0, editOrGif: false }))[0]).toEqual(slot("openai", "gpt-image-2"));
    expect((await t.router.images(cfg, { prompt: "make this mug red", references: 1, editOrGif: false }))[0]).toEqual(slot("gemini", "gemini-3-pro-image"));
    expect((await t.router.images(cfg, { prompt: "a misty forest", references: 0, editOrGif: false })).slice(0, 3)).toEqual([
      slot("gemini", "gemini-3.1-flash-image"), slot("openai", "gpt-image-2"), slot("gemini", "gemini-3-pro-image"),
    ]);
  });

  it("falls to the next model when a key is missing, whichever provider is connected", async () => {
    const t = await providers();
    expect((await t.router.images(OPENAI, { prompt: "a misty forest", references: 0, editOrGif: false }))[0]).toEqual(slot("openai", "gpt-image-2"));
    expect((await t.router.images(GEMINI, { prompt: "a logo", references: 0, editOrGif: false }))[0]).toEqual(slot("gemini", "gemini-3-pro-image"));
    expect((await t.router.images(XAI, { prompt: "a logo", references: 0, editOrGif: false }))).toEqual([slot("xai", "grok-imagine-image-2.0")]);
    expect((await t.router.images(MODELGO, { prompt: "a misty forest", references: 0, editOrGif: false }))[0]).toEqual(slot("modelgo", "gemini-3.1-flash-image"));
    expect(await t.router.images({}, { prompt: "a misty forest", references: 0, editOrGif: false })).toEqual([]);
  });

  it("prefers the maker's own key for a model several providers offer, then OpenRouter, then ModelGo", async () => {
    const t = await providers();
    const ranked = await t.router.images({ ...GEMINI, ...OPENROUTER, ...MODELGO }, { prompt: "a misty forest", references: 0, editOrGif: false });
    expect(ranked.slice(0, 3)).toEqual([slot("gemini", "gemini-3.1-flash-image"), slot("openrouter", "google/gemini-3.1-flash-image"), slot("modelgo", "gemini-3.1-flash-image")]);
  });

  it("offers only GPT-Image-2.6 on OpenAI for a markup edit or a GIF, and only the named provider when the bot names one", () => {
    const choices = [choice("openai", "gpt-image-2"), choice("openai", "gpt-image-2.6-sunburst"), choice("openrouter", "openai/gpt-image-2"), choice("gemini", "gemini-3.1-flash-image")];
    expect(rankImages(choices, { prompt: "x", references: 0, editOrGif: true })).toEqual([slot("openai", "gpt-image-2.6-sunburst")]);
    expect(rankImages(choices.slice(2), { prompt: "x", references: 0, editOrGif: true })).toEqual([]);
    expect(rankImages(choices, { prompt: "a forest", references: 0, editOrGif: false, provider: "openrouter" })).toEqual([slot("openrouter", "openai/gpt-image-2")]);
  });

  it("ranks a model the table does not name after every one it does, in its provider's order", () => {
    const choices = [choice("modelgo", "unified-image-1"), choice("modelgo", "made-up-2"), choice("modelgo", "gpt-image-1-mini")];
    expect(rankImages(choices, { prompt: "a forest", references: 0, editOrGif: false })).toEqual([slot("modelgo", "gpt-image-1-mini"), slot("modelgo", "unified-image-1"), slot("modelgo", "made-up-2")]);
  });
});

describe("the video router", () => {
  const ask = (extra: Partial<VideoRouteAsk> = {}): VideoRouteAsk => ({ prompt: "waves on a beach at sunset", frames: [], references: 0, ...extra });
  const ranked = async (cfg: VideoCredentials, extra: Partial<VideoRouteAsk> = {}) => {
    const t = await providers();
    return rankVideos(await videoModels(cfg, t.videoProviders), ask(extra)).map((clip) => `${clip.provider} ${clip.settings.model} ${clip.settings.seconds}s $${clip.settings.usd.toFixed(3)}`);
  };

  it("picks the best value general model, the cheaper of a tier first, and never an unpriced one", async () => {
    const all = await ranked(OPENROUTER);
    expect(all.slice(0, 2)).toEqual(["openrouter google/veo-3.1-lite 6s $0.300", "openrouter google/gemini-omni-1.2-flash 5s $0.348"]);
    expect(all.join("\n")).not.toMatch(/unpriced|heygen-avatar|flux-video-edit|aleph/);
    // The second tier's cheapest clip comes next, ahead of its dearer Veo 3.1 Fast.
    expect(all[2]).toBe("openrouter bytedance/seedance-2.0-mini 5s $0.378");
    expect(all.findIndex((line) => line.includes("seedance-2.0-mini"))).toBeLessThan(all.findIndex((line) => line.includes("veo-3.1-fast")));
    expect(VIDEO_GENERAL[1]).toContain("veo-3-1-fast");
  });

  it("picks a model that makes speech for a talking person, quoted speech or sound asked", async () => {
    expect((await ranked(XAI, { prompt: "a chef talking to the camera about pasta" }))[0]).toMatch(/^xai grok-imagine-video-1\.5 /);
    expect((await ranked(OPENROUTER, { prompt: 'she says "hello there"' }))[0]).toMatch(/veo-3\.1-lite/);
    const sound = await ranked(MODELGO, { audio: true });
    expect(sound[0]).toMatch(/^modelgo veo-3\.1-lite/);
    expect(sound.indexOf(sound.find((line) => line.includes("unified-video-1"))!)).toBeGreaterThan(0);
  });

  it("picks a model whose lengths reach a clip over 8 s", async () => {
    const long = await ranked(OPENROUTER, { seconds: 12 });
    expect(long[0]).toBe("openrouter google/gemini-omni-1.2-flash 12s $0.834");
    expect(long.findIndex((line) => line.includes("veo-3.1"))).toBeGreaterThan(long.findIndex((line) => line.includes("wan-3.0 ")));
  });

  it("starts from a first frame only on a model that takes one", async () => {
    const framed = await ranked(GEMINI, { frames: ["last_frame"] });
    expect(framed).toEqual([]);
    expect(await ranked(GEMINI, { frames: ["first_frame"] })).toEqual(["gemini gemini-omni-1.2-flash 5s $0.350"]);
  });

  it("prefers the maker's own key for one model, then the cheaper reseller", async () => {
    const both = await ranked({ ...GEMINI, ...OPENROUTER });
    expect(both.slice(0, 3)).toEqual(["openrouter google/veo-3.1-lite 6s $0.300", "gemini gemini-omni-1.2-flash 5s $0.350", "openrouter google/gemini-omni-1.2-flash 5s $0.348"]);
    expect(await ranked({ ...OPENROUTER, ...MODELGO }, { model: "veo-3.1-lite" })).toEqual(["openrouter google/veo-3.1-lite 6s $0.300", "modelgo veo-3.1-lite 6s $0.305"]);
  });
});

function imageDeps(cfg: ImageCredentials, t: Awaited<ReturnType<typeof providers>>) {
  const media = recordMediaCards();
  return {
    cards: media.cards,
    deps: {
      cfg, personTurn: true, daily: createImageDailyCap(scratch()), fetchImpl: t.fetchImpl, inFlight: new Map<string, number>(),
      folders: async () => ({ roots: [], vmWorkspace: null }), attached: () => null, router: t.router,
      turn: { key: "thread:turn", shown: () => media.shown().length, card: (ask: Parameters<typeof media.open>[1]) => media.open({ threadId: "thread", turnId: "turn" }, ask), keep: (image: { mime: string }) => ({ path: "/store/1", mime: image.mime }) },
    },
  };
}

describe("generate_image with the router", () => {
  it("makes the image with the routed model and names it", async () => {
    const t = await providers();
    const { deps, cards } = imageDeps({ ...OPENAI, ...GEMINI }, t);
    const outcome = await generateImageForTurn({ prompt: "a misty forest" }, deps);
    expect(outcome.body).toEqual({ text: expect.stringContaining("Gemini (gemini-3.1-flash-image)") });
    expect(cards()[0]).toMatchObject({ status: "done", model: "gemini-3.1-flash-image" });
  });

  it("lets the person's Settings, then a provider the call names, win over the router", async () => {
    const t = await providers();
    const named = imageDeps({ ...OPENAI, ...GEMINI }, t);
    expect((await generateImageForTurn({ prompt: "a misty forest", provider: "openai" }, named.deps)).body).toEqual({ text: expect.stringContaining("OpenAI (gpt-image-2)") });
    const settings = imageDeps({ ...OPENAI, ...GEMINI, imageGen: { geminiKey: "AIza-gemini", primary: { provider: "gemini", model: "gemini-2.5-flash-image" } } }, t);
    expect((await generateImageForTurn({ prompt: "a logo" }, settings.deps)).body).toEqual({ text: expect.stringContaining("Gemini (gemini-2.5-flash-image)") });
    // A call cannot show whether the person named the provider, so the person's Settings pick wins over it.
    const both = imageDeps({ ...OPENAI, ...GEMINI, imageGen: { geminiKey: "AIza-gemini", primary: { provider: "gemini" } } }, t);
    expect((await generateImageForTurn({ prompt: "a misty forest", provider: "openai" }, both.deps)).body).toEqual({ text: expect.stringContaining("Gemini (") });
    const absent = imageDeps(GEMINI, t);
    expect((await generateImageForTurn({ prompt: "a forest", provider: "xai" }, absent.deps)).body).toEqual({ error: "xAI is not connected on this computer, so no image was made. Leave provider out to use what is connected." });
  });

  it("tries the next routed model when one refuses before any work, and never after a failure that may have done some", async () => {
    const refused = await providers((host, path) => host.startsWith("generativelanguage") ? new Response("{}", { status: 429 }) : madeImage(path));
    const { deps, cards } = imageDeps({ ...OPENAI, ...GEMINI }, refused);
    expect((await generateImageForTurn({ prompt: "a misty forest" }, deps)).body).toEqual({ text: expect.stringContaining("OpenAI (gpt-image-2)") });
    expect(refused.images).toEqual(["generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-image:generateContent", "api.openai.com/v1/images/generations gpt-image-2"]);
    expect(cards()).toHaveLength(1);
    const broken = await providers((host, path) => host.startsWith("generativelanguage") ? new Response("{}", { status: 500 }) : madeImage(path));
    const failing = imageDeps({ ...OPENAI, ...GEMINI }, broken);
    expect((await generateImageForTurn({ prompt: "a misty forest" }, failing.deps)).status).toBe(502);
    expect(broken.images).toHaveLength(1);
  });
});

describe("a refusal the router moves on from", () => {
  const refusing = (status: number, body: unknown) => providers((host, path) => host.startsWith("generativelanguage") ? new Response(JSON.stringify(body), { status }) : madeImage(path));

  it("moves to the next model when a provider has no such model: a 404, or a 400 naming the model as not found or unsupported", async () => {
    for (const [status, body] of [[404, {}], [400, { error: { code: "model_not_found", message: "models/gemini-3.1-flash-image is not found" } }], [400, { error: { message: "gemini-3.1-flash-image is not supported for generateContent" } }]] as const) {
      const t = await refusing(status, body);
      const { deps } = imageDeps({ ...OPENAI, ...GEMINI }, t);
      expect((await generateImageForTurn({ prompt: "a misty forest" }, deps)).body).toEqual({ text: expect.stringContaining("OpenAI (gpt-image-2)") });
      expect(t.images).toHaveLength(2);
    }
  });

  it("never routes around a refusal of the prompt: a safety or policy answer ends the call", async () => {
    for (const body of [{ error: { message: "The request was blocked by our safety filters." } }, { error: { code: "content_policy_violation", message: "not supported by our usage policies" } }]) {
      const t = await refusing(400, body);
      const { deps, cards } = imageDeps({ ...OPENAI, ...GEMINI }, t);
      expect((await generateImageForTurn({ prompt: "a misty forest" }, deps)).status).toBe(502);
      expect(t.images).toHaveLength(1);
      expect(cards()[0]).toMatchObject({ status: "failed" });
    }
  });
});

describe("generate_video with the router", () => {
  function videoDeps(cfg: VideoCredentials, t: Awaited<ReturnType<typeof providers>>): VideoToolDeps & { cards: () => unknown[] } {
    const media = recordMediaCards(), folder = scratch(), dataDir = scratch();
    return {
      cfg, providers: t.videoProviders, router: t.router, personTurn: true, turn: "turn-1", clips: new Map(), threadId: "thread", daily: createVideoDailyCap(dataDir),
      folders: async () => ({ roots: [folder], vmWorkspace: null }), card: (ask) => media.open({ threadId: "thread", turnId: "turn-1" }, ask),
      show: async (saved) => ({ kind: "file", path: `/store/${saved}`, mime: "video/mp4", name: saved }), tempDir: join(dataDir, "video-tmp"), signal: new AbortController().signal,
      clock: { now: () => 0, sleep: async () => {} }, cards: media.cards,
    };
  }
  const posts = (t: Awaited<ReturnType<typeof providers>>) => [...t.openrouter.requests.filter((request) => request.method === "POST").map((request) => `openrouter ${String(request.body?.model)}`),
    ...t.modelgo.requests.filter((request) => request.method === "POST").map((request) => `modelgo ${String(request.body?.model)}`)];

  it("makes the clip with the routed model; the person's Settings pick wins, and a model the call names steers only Automatic", async () => {
    const t = await providers();
    const auto = videoDeps({ ...OPENROUTER, ...MODELGO }, t);
    expect((await generateVideoForTurn({ prompt: "waves on a beach" }, auto)).body).toEqual({ text: expect.stringContaining("made by google/veo-3.1-lite on OpenRouter") });
    const named = videoDeps({ ...OPENROUTER, ...MODELGO }, t);
    expect((await generateVideoForTurn({ prompt: "waves", model: "minimax-h3" }, named)).body).toEqual({ text: expect.stringContaining("made by minimax-h3 on ModelGo") });
    const settings = videoDeps({ ...OPENROUTER, ...MODELGO, videoGen: { provider: "openrouter", model: "bytedance/seedance-2.0-mini" } }, t);
    expect((await generateVideoForTurn({ prompt: "waves" }, settings)).body).toEqual({ text: expect.stringContaining("made by bytedance/seedance-2.0-mini on OpenRouter") });
    const overridden = videoDeps({ ...OPENROUTER, ...MODELGO, videoGen: { provider: "openrouter", model: "bytedance/seedance-2.0-mini" } }, t);
    expect((await generateVideoForTurn({ prompt: "waves", model: "minimax-h3" }, overridden)).body).toEqual({ text: expect.stringContaining("made by bytedance/seedance-2.0-mini on OpenRouter") });
  });

  it("sends the clip to the next routed model when one is refused before any job, and never after one may have started", async () => {
    const refused = await providers();
    refused.openrouter.script.submitStatus = 402;
    const deps = videoDeps({ ...OPENROUTER, ...MODELGO }, refused);
    expect((await generateVideoForTurn({ prompt: "waves", model: "veo-3.1-lite" }, deps)).body).toEqual({ text: expect.stringContaining("made by veo-3.1-lite on ModelGo") });
    expect(posts(refused)).toEqual(["openrouter google/veo-3.1-lite", "modelgo veo-3.1-lite"]);
    expect(deps.cards()).toEqual([expect.objectContaining({ status: "done", model: "veo-3.1-lite" })]);
    const missing = await providers(undefined, () => new Response(JSON.stringify({ error: { message: "No endpoints found for google/veo-3.1-lite" } }), { status: 404 }));
    expect((await generateVideoForTurn({ prompt: "waves", model: "veo-3.1-lite" }, videoDeps({ ...OPENROUTER, ...MODELGO }, missing))).body).toEqual({ text: expect.stringContaining("on ModelGo") });
    const policy = await providers(undefined, () => new Response(JSON.stringify({ error: { message: "This request was flagged by the moderation system" } }), { status: 400 }));
    expect((await generateVideoForTurn({ prompt: "waves", model: "veo-3.1-lite" }, videoDeps({ ...OPENROUTER, ...MODELGO }, policy))).status).toBe(502);
    expect(posts(policy)).toEqual(["openrouter google/veo-3.1-lite"]);
    const unknown = await providers();
    unknown.openrouter.script.submitStatus = 500;
    const lost = videoDeps({ ...OPENROUTER, ...MODELGO }, unknown);
    expect((await generateVideoForTurn({ prompt: "waves", model: "veo-3.1-lite" }, lost)).status).toBe(504);
    expect(posts(unknown)).toEqual(["openrouter google/veo-3.1-lite"]);
  });
});

describe("with no key connected", () => {
  const context = (path: string, body: unknown, personTurn = true) => {
    let answer: { status: number; body: unknown } | undefined;
    const folder = scratch();
    return {
      ctx: {
        method: "POST", path, res: new ServerResponse(new IncomingMessage(new Socket())), json: ((_res: unknown, status: number, sent: unknown) => { answer = { status, body: sent }; }) as never,
        readBody: async () => body, threadId: "thread", requireActive: () => {}, personTurn, folders: async () => ({ roots: [folder], vmWorkspace: null }),
        show: async (saved: string) => ({ kind: "file" as const, path: `/store/${saved}`, mime: "video/mp4", name: saved }),
      },
      answer: () => answer!,
    };
  };

  it("asks for a key with request_credential and makes nothing, then makes the image on the next call once a key is saved", async () => {
    const t = await providers();
    const cfg: ImageCredentials = {};
    const media = recordMediaCards();
    const routes = createImageToolRoutes({
      config: () => cfg, router: t.router, fetchImpl: t.fetchImpl, dataDir: scratch(), conversationImage: () => null, liveTurn: () => "turn",
      key: (threadId, turnId) => `${threadId}:${turnId}`, images: () => 0, card: media.open, keep: (image) => ({ path: "/store/1", mime: image.mime }),
    });
    const first = context("/api/internal/images/generate", { prompt: "an owl" });
    await routes.internal(first.ctx);
    expect(first.answer()).toEqual({ status: 409, body: { error: IMAGE_MESSAGES.notSetUp } });
    expect(IMAGE_MESSAGES.notSetUp).toContain("request_credential");
    expect([...t.images, ...media.cards()]).toEqual([]);
    const outside = context("/api/internal/images/generate", { prompt: "an owl" }, false);
    await routes.internal(outside.ctx);
    expect(outside.answer()).toEqual({ status: 403, body: { error: IMAGE_MESSAGES.notPerson } });
    // The person saves a Gemini key on the card; the running config changes in place, and the next call reads it.
    cfg.tts = { geminiKey: "AIza-saved-mid-turn" };
    const second = context("/api/internal/images/generate", { prompt: "an owl" });
    await routes.internal(second.ctx);
    expect(second.answer()).toEqual({ status: 201, body: { text: expect.stringContaining("Gemini (gemini-3.1-flash-image)") } });
    expect(t.images).toEqual(["generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-image:generateContent"]);
  });

  it("asks for a key for a clip too, and makes it once an OpenRouter key is saved", async () => {
    const t = await providers();
    const cfg: VideoCredentials = {};
    const media = recordMediaCards();
    const routes = createVideoToolRoutes({
      config: () => cfg, providers: t.videoProviders, router: t.router, dataDir: scratch(), conversationImage: () => null, liveTurn: () => "turn",
      card: media.open, clock: { now: () => 0, sleep: async () => {} },
    });
    const first = context("/api/internal/videos/generate", { prompt: "waves" });
    await routes.internal(first.ctx);
    expect(first.answer()).toEqual({ status: 409, body: { error: VIDEO_MESSAGES.notSetUp } });
    expect(t.openrouter.requests.filter((request) => request.method === "POST")).toEqual([]);
    cfg.openrouter = { key: "sk-or-v1-saved-mid-turn" };
    const second = context("/api/internal/videos/generate", { prompt: "waves" });
    await routes.internal(second.ctx);
    expect(second.answer()).toEqual({ status: 201, body: { text: expect.stringContaining("made by google/veo-3.1-lite on OpenRouter") } });
  });
});
