import { describe, expect, it, vi } from "vitest";

import { IMAGE_DEFAULT_MODELS } from "../shared/image-generation.ts";
import { keepKeysOutOfImageModels } from "./image-generation-config.ts";
import { generateImage, imageGenerationReady, imageProviderKey, imageSlots, markupProblem } from "./image-generation.ts";
import { clearImageCatalogCache } from "./image-model-capabilities.ts";
import { fakeModelgo } from "./testing/fake-modelgo.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const BOTH = {
  imageGen: { key: "openai-secret", primary: { provider: "openai" as const }, fallback: { provider: "xai" as const } },
  xai: { key: "xai-secret" },
};

function imageResponse(): Response {
  return new Response(JSON.stringify({ data: [{ b64_json: PNG.toString("base64") }] }), { status: 200 });
}

function geminiResponse(): Response {
  return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: PNG.toString("base64") } }] } }] }), { status: 200 });
}

function hostOf(call: Parameters<typeof fetch>): string {
  return new URL(String(call[0])).host;
}

describe("image slots", () => {
  it("reads an older single-provider config as the base with no backup", () => {
    expect(imageSlots({ imageGen: { provider: "custom", customModel: "local/image" } })).toEqual({
      primary: { provider: "custom", model: "local/image" }, fallback: null,
    });
    expect(imageSlots({})).toEqual({ primary: { provider: "openai", model: IMAGE_DEFAULT_MODELS.openai }, fallback: null });
  });

  it("prefers the saved base over the older provider field and fills each provider's default model", () => {
    expect(imageSlots({ imageGen: { provider: "custom", primary: { provider: "xai" }, fallback: { provider: "openai", model: "gpt-image-2" } } })).toEqual({
      primary: { provider: "xai", model: "grok-imagine-image-2.0" },
      fallback: { provider: "openai", model: "gpt-image-2" },
    });
  });

  it("replaces a saved shut-down OpenAI image model with the current default", () => {
    expect(imageSlots({ imageGen: { primary: { provider: "openai", model: "gpt-image-1" } } }).primary).toEqual({ provider: "openai", model: IMAGE_DEFAULT_MODELS.openai });
    expect(imageSlots({ imageGen: { primary: { provider: "xai" }, fallback: { provider: "openai", model: "gpt-image-1-mini" } } })).toEqual({
      primary: { provider: "xai", model: "grok-imagine-image-2.0" },
      fallback: { provider: "openai", model: IMAGE_DEFAULT_MODELS.openai },
    });
    expect(imageSlots({ imageGen: { primary: { provider: "modelgo", model: "gpt-image-1" } } }).primary.model).toBe("gpt-image-1");
  });

  it("ignores a backup identical to the base", () => {
    expect(imageSlots({ imageGen: { primary: { provider: "xai" }, fallback: { provider: "xai" } } }).fallback).toBeNull();
  });
});

describe("one connection per provider", () => {
  const sentKey = async (cfg: Parameters<typeof generateImage>[0]) => {
    const fetchMock = vi.fn<typeof fetch>(async () => imageResponse());
    await generateImage(cfg, { prompt: "owl" }, { fetchImpl: fetchMock });
    return `${hostOf(fetchMock.mock.calls[0]!)} ${new Headers(fetchMock.mock.calls[0]![1]?.headers).get("authorization")}`;
  };

  it("makes OpenAI images with the OpenAI connection's key, and with a key saved for images when there is one", async () => {
    expect(await sentKey({ openai: { key: "sk-chat" } })).toBe("api.openai.com Bearer sk-chat");
    expect(await sentKey({ openai: { key: "sk-chat" }, imageGen: { key: "sk-image" } })).toBe("api.openai.com Bearer sk-image");
  });

  it("makes Gemini images with the Gemini key saved for voices, and with the one saved for images when there is one", async () => {
    const sentGeminiKey = async (cfg: Parameters<typeof generateImage>[0]) => {
      const fetchMock = vi.fn<typeof fetch>(async () => geminiResponse());
      await generateImage(cfg, { prompt: "owl" }, { fetchImpl: fetchMock });
      return `${hostOf(fetchMock.mock.calls[0]!)} ${new Headers(fetchMock.mock.calls[0]![1]?.headers).get("x-goog-api-key")}`;
    };
    expect(await sentGeminiKey({ tts: { geminiKey: "voice-key" } })).toBe("generativelanguage.googleapis.com voice-key");
    expect(await sentGeminiKey({ tts: { geminiKey: "voice-key" }, imageGen: { geminiKey: "image-key" } })).toBe("generativelanguage.googleapis.com image-key");
  });

  it("keeps xAI and OpenRouter on their connection, and Custom on its own key only", () => {
    const cfg = { openai: { key: "sk-chat" }, xai: { key: "x" }, openrouter: { key: "or" }, imageGen: { customApiKey: "gateway" } };
    expect((["xai", "openrouter", "custom", "higgsfield"] as const).map((provider) => imageProviderKey(cfg, provider))).toEqual(["x", "or", "gateway", ""]);
    expect(imageProviderKey({ openai: { key: "sk-chat" } }, "custom")).toBe("");
  });

  it("picks the first connected provider as the base when the person never chose one: OpenAI, Gemini, OpenRouter, xAI, then ModelGo", () => {
    const [openai, gemini, openrouter, xai, modelgo] = [{ openai: { key: "sk" } }, { tts: { geminiKey: "g" } }, { openrouter: { key: "or" } }, { xai: { key: "x" } }, { modelgo: { key: "mg" } }];
    const base = (cfg: Parameters<typeof imageSlots>[0]) => imageSlots(cfg).primary.provider;
    expect(base({ ...openai, ...gemini, ...openrouter, ...xai, ...modelgo })).toBe("openai");
    expect(base({ ...gemini, ...openrouter, ...xai })).toBe("gemini");
    expect(base({ ...openrouter, ...xai })).toBe("openrouter");
    expect(base({ ...xai, ...modelgo })).toBe("xai");
    expect(imageSlots(xai).primary).toEqual({ provider: "xai", model: "grok-imagine-image-2.0" });
    expect(imageSlots(modelgo).primary).toEqual({ provider: "modelgo", model: "gpt-image-2" });
    for (const cfg of [openai, gemini, openrouter, xai, modelgo]) expect(imageGenerationReady(cfg)).toBe(true);
    expect(imageGenerationReady({})).toBe(false);
  });

  it("keeps the person's own base whatever else is connected", () => {
    const connected = { openai: { key: "sk" }, xai: { key: "x" } };
    expect(imageSlots({ ...connected, imageGen: { primary: { provider: "xai" } } }).primary.provider).toBe("xai");
    expect(imageSlots({ ...connected, imageGen: { provider: "custom", customModel: "local/image" } }).primary.provider).toBe("custom");
    expect(imageGenerationReady({ xai: { key: "x" }, imageGen: { primary: { provider: "gemini" } } })).toBe(false);
  });

  it("refuses to save a connection's key as a model", () => {
    const disk = { openai: { key: "chat-key" }, tts: { geminiKey: "voice-key" }, imageGen: {} };
    for (const model of ["chat-key", "voice-key"]) {
      expect(() => keepKeysOutOfImageModels(disk, { primary: { provider: "openai", model } })()).toThrow("This is an API key, not a model ID");
    }
    expect(() => keepKeysOutOfImageModels(disk, { primary: { provider: "openai", model: "gpt-image-2" } })()).not.toThrow();
  });

  it("never uses a connection's key that was saved as a model", () => {
    expect(imageSlots({ openai: { key: "chat-key-saved-as-model" }, imageGen: { primary: { provider: "openai", model: "chat-key-saved-as-model" } } }).primary.model).toBe(IMAGE_DEFAULT_MODELS.openai);
  });
});

describe("complexity", () => {
  const sent = async (model: string, complexity?: "low" | "medium" | "high") => {
    const fetchMock = vi.fn(async () => imageResponse());
    const cfg = { imageGen: { key: "openai-secret", primary: { provider: "openai" as const, model }, ...(complexity && { complexity }) } };
    await generateImage(cfg, { prompt: "owl" }, { fetchImpl: fetchMock });
    return JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body));
  };

  it("goes to GPT-Image-2.6 models when set", async () => {
    expect((await sent("gpt-image-2.6-sunburst", "low")).complexity).toBe("low");
    expect((await sent("gpt-image-2.6-flare", "medium")).complexity).toBe("medium");
  });

  it("is left out when unset, and never sent to other models", async () => {
    expect(await sent("gpt-image-2.6-flare")).not.toHaveProperty("complexity");
    expect(await sent("gpt-image-2", "low")).not.toHaveProperty("complexity");
  });
});

describe("animated GIF", () => {
  const GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
  const gifResponse = () => new Response(JSON.stringify({ data: [{ b64_json: GIF.toString("base64") }] }), { status: 200 });
  const cfg = (model: string) => ({ imageGen: { key: "openai-secret", primary: { provider: "openai" as const, model } } });

  it("asks a GPT-Image-2.6 model for a gif with its frame settings and returns it", async () => {
    const fetchMock = vi.fn(async () => gifResponse());
    const image = await generateImage(cfg("gpt-image-2.6-flare"), { prompt: "owl", gif: { frames: 6, frameDurationMs: 100 } }, { fetchImpl: fetchMock });
    expect(image.mime).toBe("image/gif");
    expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toMatchObject({ output_format: "gif", frame_count: 6, frame_duration_ms: 100 });
  });

  it("refuses other models before any request", async () => {
    const fetchMock = vi.fn(async () => gifResponse());
    await expect(generateImage(cfg("gpt-image-2"), { prompt: "owl", gif: {} }, { fetchImpl: fetchMock })).rejects.toThrow(/GPT-Image-2.6/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("still rejects a gif nobody asked for", async () => {
    await expect(generateImage(cfg("gpt-image-2.6-flare"), { prompt: "owl" }, { fetchImpl: vi.fn(async () => gifResponse()) })).rejects.toThrow(/invalid or oversized/);
  });
});

describe("image edits", () => {
  const png = (width: number, height: number, colorType: number) => {
    const head = Buffer.alloc(26);
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(head);
    head.writeUInt32BE(width, 16); head.writeUInt32BE(height, 20); head[24] = 8; head[25] = colorType;
    return { bytes: head, mime: "image/png" };
  };
  const cfg = (model: string) => ({ imageGen: { key: "openai-secret", primary: { provider: "openai" as const, model } } });

  it("posts the image and the markup to /images/edits with no generated size", async () => {
    const fetchMock = vi.fn(async () => imageResponse());
    const image = png(64, 64, 2), markup = png(64, 64, 6);
    await generateImage(cfg("gpt-image-2.6-sunburst"), { prompt: "remove the circled cup", edit: { image, markup } }, { fetchImpl: fetchMock });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const form = init.body as FormData;
    expect(url).toBe("https://api.openai.com/v1/images/edits");
    expect(init.headers).not.toHaveProperty("content-type");
    expect(form.get("model")).toBe("gpt-image-2.6-sunburst");
    expect(form.get("prompt")).toBe("remove the circled cup");
    expect(Buffer.from(await (form.get("image") as Blob).arrayBuffer())).toEqual(image.bytes);
    expect((form.get("markup") as Blob).type).toBe("image/png");
    expect(Buffer.from(await (form.get("markup") as Blob).arrayBuffer())).toEqual(markup.bytes);
    expect(form.has("size")).toBe(false);
  });

  it("refuses markup edits on models that are not GPT-Image-2.6 before any request", async () => {
    const fetchMock = vi.fn(async () => imageResponse());
    await expect(generateImage(cfg("gpt-image-2"), { prompt: "x", edit: { image: png(8, 8, 2), markup: png(8, 8, 6) } }, { fetchImpl: fetchMock })).rejects.toThrow(/GPT-Image-2.6/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a shape override for a native edit before sending an image", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => imageResponse());
    await expect(generateImage(cfg("gpt-image-2.6-sunburst"), { prompt: "owl", aspect: "16:9", edit: { image: png(64, 64, 2) } }, { fetchImpl: fetchMock })).rejects.toThrow(/shape/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("routes plain edits without markup through reference-capable providers", async () => {
    clearImageCatalogCache();
    const fetchMock = vi.fn<typeof fetch>(async (url) => String(url).includes("/images/models")
      ? new Response(JSON.stringify({ data: [{ id: "meta/muse-image-2", supported_parameters: { input_references: { max: 10 } } }] }))
      : imageResponse());
    const image = png(64, 64, 2);
    await generateImage(
      { openrouter: { key: "or-key" }, imageGen: { primary: { provider: "openrouter", model: "meta/muse-image-2" } } },
      { prompt: "make the sky dusk", edit: { image }, params: { seed: 7, model: "evil", prompt: "evil" } },
      { fetchImpl: fetchMock },
    );
    const [url, init] = fetchMock.mock.calls.at(-1)!;
    const sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(String(url)).toBe("https://openrouter.ai/api/v1/images");
    expect(sent.model).toBe("meta/muse-image-2");
    expect(sent.prompt).toBe("make the sky dusk");
    expect(sent.seed).toBe(7);
    expect(Array.isArray(sent.input_references)).toBe(true);
    expect((sent.input_references as unknown[]).length).toBe(1);
  });

  it("uses model-specific aspect ratios for Gemini image models", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => geminiResponse());
    await expect(generateImage(
      { tts: { geminiKey: "g" }, imageGen: { primary: { provider: "gemini", model: "gemini-2.5-flash-image" } } },
      { prompt: "tall banner", aspect: "1:4" },
      { fetchImpl: fetchMock },
    )).rejects.toThrow(/does not take the shape 1:4/);
    expect(fetchMock).not.toHaveBeenCalled();

    await generateImage(
      { tts: { geminiKey: "g" }, imageGen: { primary: { provider: "gemini", model: "gemini-3.1-flash-image" } } },
      { prompt: "tall banner", aspect: "1:4" },
      { fetchImpl: fetchMock },
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("explains a markup that cannot be used", () => {
    const image = png(64, 64, 2);
    expect(markupProblem(image, png(64, 64, 6))).toBeNull();
    expect(markupProblem(image, png(64, 64, 2))).toMatch(/transparent/);
    expect(markupProblem(image, png(32, 64, 6))).toMatch(/same size/);
    expect(markupProblem(image, { bytes: Buffer.from("not a png"), mime: "image/png" })).toMatch(/must be a PNG/);
  });
});

describe("reference images", () => {
  const orb = { bytes: Buffer.from("orb"), mime: "image/png" };
  const arena = { bytes: Buffer.from("arena"), mime: "image/jpeg" };
  const references = [orb, arena];
  const dataUrl = (image: typeof orb) => `data:${image.mime};base64,${image.bytes.toString("base64")}`;
  const sent = async (cfg: Parameters<typeof generateImage>[0], answer = imageResponse()) => {
    const fetchMock = vi.fn<typeof fetch>(async () => answer.clone());
    const made = await generateImage(cfg, { prompt: "orb gladiators in the colosseum", aspect: "16:9", references }, { fetchImpl: fetchMock });
    const [url, init] = fetchMock.mock.calls.at(-1)!;
    return { made, url, init: init!, fetchMock };
  };

  it("sends OpenAI each reference as an image[] part at /images/edits, keeping the size", async () => {
    const { url, init } = await sent({ imageGen: { key: "openai-secret", primary: { provider: "openai", model: "gpt-image-2" } } });
    const form = init.body as FormData;
    expect(url).toBe("https://api.openai.com/v1/images/edits");
    expect(init.headers).toEqual({ authorization: "Bearer openai-secret" });
    expect(form.get("model")).toBe("gpt-image-2");
    expect(form.get("size")).toBe("1536x864");
    const parts = form.getAll("image[]") as Blob[];
    expect(await Promise.all(parts.map(async (part) => [part.type, Buffer.from(await part.arrayBuffer()).toString()]))).toEqual([["image/png", "orb"], ["image/jpeg", "arena"]]);
  });

  it("sends xAI the references as images at /images/edits", async () => {
    const { url, init } = await sent({ xai: { key: "xai-secret" }, imageGen: { primary: { provider: "xai" } } });
    expect(url).toBe("https://api.x.ai/v1/images/edits");
    expect(init.headers).toMatchObject({ authorization: "Bearer xai-secret" });
    expect(JSON.parse(String(init.body))).toEqual({
      model: "grok-imagine-image-2.0", prompt: "orb gladiators in the colosseum", response_format: "b64_json", aspect_ratio: "16:9",
      images: references.map((image) => ({ type: "image_url", url: dataUrl(image) })),
    });
  });

  it("sends OpenRouter the references as input_references on its image endpoint", async () => {
    const { url, init } = await sent({ openrouter: { key: "or-secret" }, imageGen: { primary: { provider: "openrouter" } } });
    expect(url).toBe("https://openrouter.ai/api/v1/images");
    expect(JSON.parse(String(init.body))).toEqual({
      model: "google/gemini-2.5-flash-image", prompt: "orb gladiators in the colosseum", aspect_ratio: "16:9",
      input_references: references.map((image) => ({ type: "image_url", image_url: { url: dataUrl(image) } })),
    });
  });

  it("sends Gemini the references as inline parts to the native generateContent, and reads the final image from its answer", async () => {
    const draft = { thought: true, inlineData: { mimeType: "image/png", data: Buffer.from("draft").toString("base64") } };
    const answer = new Response(JSON.stringify({ candidates: [{ content: { parts: [draft, { text: "Here they are." }, { inlineData: { mimeType: "image/png", data: PNG.toString("base64") } }] } }] }));
    const { made, url, init } = await sent({ imageGen: { geminiKey: "gemini-secret", primary: { provider: "gemini" } } }, answer);
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent");
    expect(init.headers).toEqual({ "content-type": "application/json", "x-goog-api-key": "gemini-secret" });
    expect(JSON.parse(String(init.body))).toEqual({
      contents: [{ parts: [
        { text: "orb gladiators in the colosseum" },
        ...references.map((image) => ({ inlineData: { mimeType: image.mime, data: image.bytes.toString("base64") } })),
      ] }],
      generationConfig: { responseModalities: ["TEXT", "IMAGE"], imageConfig: { aspectRatio: "16:9" } },
    });
    expect(made).toMatchObject({ provider: "gemini", bytes: PNG, mime: "image/png" });
  });

  it("says so when Gemini answers without an image", async () => {
    const answer = new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "I can't make that." }] } }] }));
    await expect(sent({ imageGen: { geminiKey: "gemini-secret", primary: { provider: "gemini" } } }, answer)).rejects.toThrow("Gemini returned no generated image");
  });

  it("moves past a base that cannot take references to a backup that can, without calling the base, and says why", async () => {
    const cfg = { xai: { key: "xai-secret" }, imageGen: { customUrl: "http://127.0.0.1:4711/v1", customModel: "local", primary: { provider: "custom" as const }, fallback: { provider: "xai" as const } } };
    const { made, fetchMock } = await sent(cfg);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(hostOf(fetchMock.mock.calls[0]!)).toBe("api.x.ai");
    expect(made).toMatchObject({ provider: "xai", usedFallback: true, baseError: "Custom cannot make an image from reference images; OpenAI, xAI, Gemini, OpenRouter, and ModelGo can" });
  });

  it("refuses before any request when neither the base nor the backup can take references", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => imageResponse());
    const cfg = { imageGen: { customUrl: "http://127.0.0.1:4711/v1", customModel: "local", primary: { provider: "custom" as const } } };
    await expect(generateImage(cfg, { prompt: "orb", references }, { fetchImpl: fetchMock })).rejects.toMatchObject({
      status: 409, message: "Custom cannot make an image from reference images; OpenAI, xAI, Gemini, OpenRouter, and ModelGo can",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("provider requests", () => {
  it("makes a Gemini image model's images on Google's native generateContent, references or not, with the Gemini key alone", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => geminiResponse());
    const cfg = { ...BOTH, imageGen: { ...BOTH.imageGen, geminiKey: "gemini-secret", primary: { provider: "gemini" as const } } };
    await expect(generateImage(cfg, { prompt: "owl" }, { fetchImpl: fetchMock })).resolves.toMatchObject({ provider: "gemini", model: "gemini-2.5-flash-image" });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent");
    expect(init?.headers).toMatchObject({ "x-goog-api-key": "gemini-secret" });
    expect(JSON.stringify(init)).not.toMatch(/openai-secret|xai-secret|authorization/i);
    expect(JSON.parse(String(init?.body))).toEqual({ contents: [{ parts: [{ text: "owl" }] }], generationConfig: { responseModalities: ["TEXT", "IMAGE"], imageConfig: { aspectRatio: "1:1" } } });
  });

  it("keeps Google's OpenAI-compatible image route for a model typed for Gemini that is not one of its image models", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => imageResponse());
    const cfg = { imageGen: { geminiKey: "gemini-secret", primary: { provider: "gemini" as const, model: "imagen-4.0-generate-001" } } };
    await generateImage(cfg, { prompt: "owl" }, { fetchImpl: fetchMock });
    expect(fetchMock.mock.calls[0]![0]).toBe("https://generativelanguage.googleapis.com/v1beta/openai/images/generations");
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toMatchObject({ model: "imagen-4.0-generate-001", size: "1024x1024" });
  });

  it("reuses the OpenRouter key at OpenRouter's image endpoint with the chosen model and shape", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => imageResponse());
    const cfg = { ...BOTH, openrouter: { key: "or-secret" }, imageGen: { ...BOTH.imageGen, primary: { provider: "openrouter" as const, model: "black-forest-labs/flux.2-pro" } } };
    await generateImage(cfg, { prompt: "owl", aspect: "16:9" }, { fetchImpl: fetchMock });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://openrouter.ai/api/v1/images");
    expect(init?.headers).toMatchObject({ authorization: "Bearer or-secret" });
    expect(JSON.parse(String(init?.body))).toEqual({ model: "black-forest-labs/flux.2-pro", prompt: "owl", aspect_ratio: "16:9" });
  });

  it("sends OpenRouter the resolution and file type the model's catalog offers", async () => {
    clearImageCatalogCache();
    const catalog = { data: [{ id: "meta/muse-image-2", supported_parameters: { aspect_ratio: { type: "enum", values: ["1:1", "3:4"] }, resolution: { type: "enum", values: ["2K", "4K"] }, output_format: { type: "enum", values: ["png", "webp"] } } }] };
    const fetchMock = vi.fn<typeof fetch>(async (input) => String(input) === "https://openrouter.ai/api/v1/images/models" ? new Response(JSON.stringify(catalog)) : imageResponse());
    const cfg = { openrouter: { key: "or-secret" }, imageGen: { primary: { provider: "openrouter" as const, model: "meta/muse-image-2" } } };
    await generateImage(cfg, { prompt: "owl", aspect: "3:4", resolution: "4K", outputFormat: "png" }, { fetchImpl: fetchMock });
    const [url, init] = fetchMock.mock.calls.at(-1)!;
    expect(url).toBe("https://openrouter.ai/api/v1/images");
    expect(JSON.parse(String(init?.body))).toEqual({ model: "meta/muse-image-2", prompt: "owl", aspect_ratio: "3:4", resolution: "4K", output_format: "png" });
  });

  it("refuses a shape the model's catalog does not list, before the image request", async () => {
    clearImageCatalogCache();
    const catalog = { data: [{ id: "meta/muse-image-2", supported_parameters: { aspect_ratio: { type: "enum", values: ["1:1"] } } }] };
    const fetchMock = vi.fn<typeof fetch>(async (input) => String(input) === "https://openrouter.ai/api/v1/images/models" ? new Response(JSON.stringify(catalog)) : imageResponse());
    const cfg = { openrouter: { key: "or-secret" }, imageGen: { primary: { provider: "openrouter" as const, model: "meta/muse-image-2" } } };
    await expect(generateImage(cfg, { prompt: "owl", aspect: "3:4" }, { fetchImpl: fetchMock })).rejects.toThrow("This model does not take the shape 3:4. It takes: 1:1.");
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === "https://openrouter.ai/api/v1/images")).toHaveLength(0);
  });

  it("refuses a resolution or file type on a provider that maps three fixed shapes", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => imageResponse());
    const openaiOnly = { imageGen: { key: "openai-secret", primary: { provider: "openai" as const, model: "dall-e-3" } } };
    await expect(generateImage(openaiOnly, { prompt: "owl", resolution: "4K" }, { fetchImpl: fetchMock })).rejects.toMatchObject({ status: 400 });
    await expect(generateImage(openaiOnly, { prompt: "owl", aspect: "3:4" }, { fetchImpl: fetchMock })).rejects.toMatchObject({ status: 400 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("gives xAI the shapes and resolution tiers it documents, in its own spelling", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => imageResponse());
    const cfg = { xai: { key: "xai-secret" }, imageGen: { primary: { provider: "xai" as const } } };
    await generateImage(cfg, { prompt: "owl", aspect: "3:4", resolution: "2K" }, { fetchImpl: fetchMock });
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toMatchObject({ aspect_ratio: "3:4", resolution: "2k" });
  });

  it("gives a Gemini 3 image model its shape and size tier on native generateContent", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => geminiResponse());
    const cfg = { imageGen: { geminiKey: "gemini-secret", primary: { provider: "gemini" as const, model: "gemini-3-pro-image" } } };
    await generateImage(cfg, { prompt: "owl", aspect: "3:4", resolution: "4K" }, { fetchImpl: fetchMock });
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toMatchObject({ generationConfig: { imageConfig: { aspectRatio: "3:4", imageSize: "4K" } } });
  });

  it("refuses a size tier on the Gemini image model fixed at 1K", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => geminiResponse());
    const cfg = { imageGen: { geminiKey: "gemini-secret", primary: { provider: "gemini" as const, model: "gemini-2.5-flash-image" } } };
    await expect(generateImage(cfg, { prompt: "owl", resolution: "4K" }, { fetchImpl: fetchMock })).rejects.toMatchObject({ status: 400 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends OpenAI the file type asked for", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => imageResponse());
    await generateImage(BOTH, { prompt: "owl", outputFormat: "png" }, { fetchImpl: fetchMock });
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toMatchObject({ output_format: "png" });
  });

  it("refuses an output_format with an animated GIF, which is a GIF whatever was asked", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => imageResponse());
    await expect(generateImage(BOTH, { prompt: "owl", gif: { frames: 4 }, outputFormat: "png" }, { fetchImpl: fetchMock })).rejects.toMatchObject({ status: 400 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps explicit image quality and blocks extra wire keys", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => imageResponse());
    await generateImage(BOTH, { prompt: "owl", params: { quality: "high", aspect_ratio: "invalid", webhook: "ignored" } }, { fetchImpl: fetchMock });
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
    expect(body.quality).toBe("high");
    expect(body).not.toHaveProperty("aspect_ratio");
    expect(body).not.toHaveProperty("webhook");
  });

  it("maps a wide request to OpenAI's landscape size at the provider's normal quality", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => imageResponse());
    await generateImage(BOTH, { prompt: "owl", aspect: "16:9" }, { fetchImpl: fetchMock });
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toMatchObject({ size: "1536x864", quality: "auto" });
  });

  it("accepts a Custom provider that sends url and revised_prompt as null next to the image", async () => {
    const body = { created: 1, data: [{ b64_json: PNG.toString("base64"), url: null, revised_prompt: null }] };
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status: 200 }));
    const cfg = { imageGen: { customUrl: "http://127.0.0.1:4711/v1/openai", customApiKey: "custom-secret", customModel: "vendor/image-model", primary: { provider: "custom" as const } } };
    await expect(generateImage(cfg, { prompt: "owl" }, { fetchImpl: fetchMock })).resolves.toMatchObject({ provider: "custom", model: "vendor/image-model", bytes: PNG, mime: "image/png" });
  });

  it("still asks for inline image data when a provider sends only a url", async () => {
    const body = { data: [{ b64_json: null, url: "https://images.example/owl.png" }] };
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status: 200 }));
    await expect(generateImage({ imageGen: { key: "openai-secret" } }, { prompt: "owl" }, { fetchImpl: fetchMock })).rejects.toThrow("must return base64 image data (b64_json)");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["gemini", "openrouter"] as const)("treats %s without its key as not set up, so the backup takes over", async (provider) => {
    const fetchMock = vi.fn<typeof fetch>(async () => imageResponse());
    const cfg = { ...BOTH, imageGen: { ...BOTH.imageGen, primary: { provider } } };
    await expect(generateImage(cfg, { prompt: "owl" }, { fetchImpl: fetchMock })).resolves.toMatchObject({ provider: "xai", usedFallback: true });
  });
});

describe("generateImage with a backup", () => {
  it("uses only the base when it succeeds", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => imageResponse());
    await expect(generateImage(BOTH, { prompt: "owl" }, { fetchImpl: fetchMock })).resolves.toMatchObject({
      mime: "image/png", provider: "openai", model: IMAGE_DEFAULT_MODELS.openai, usedFallback: false,
    });
    expect(fetchMock.mock.calls.map(hostOf)).toEqual(["api.openai.com"]);
  });

  it("moves to the backup when the base has no key, without calling the base", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => imageResponse());
    const cfg = { ...BOTH, imageGen: { ...BOTH.imageGen, key: "" } };
    await expect(generateImage(cfg, { prompt: "owl" }, { fetchImpl: fetchMock })).resolves.toMatchObject({ provider: "xai", usedFallback: true });
    expect(fetchMock.mock.calls.map(hostOf)).toEqual(["api.x.ai"]);
  });

  it.each([401, 402, 403, 429])("moves to the backup when the base answers HTTP %s", async (status) => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("{}", { status }))
      .mockResolvedValueOnce(imageResponse());
    await expect(generateImage(BOTH, { prompt: "owl" }, { fetchImpl: fetchMock })).resolves.toMatchObject({ provider: "xai", usedFallback: true });
    expect(fetchMock.mock.calls.map(hostOf)).toEqual(["api.openai.com", "api.x.ai"]);
  });

  it("moves to the backup when the base refuses with a body that breaks mid-stream", async () => {
    const broken = new ReadableStream<Uint8Array>({ pull: (controller) => controller.error(new Error("socket hang up")) });
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(broken, { status: 429 }))
      .mockResolvedValueOnce(imageResponse());
    await expect(generateImage(BOTH, { prompt: "owl" }, { fetchImpl: fetchMock })).resolves.toMatchObject({ provider: "xai", usedFallback: true });
  });

  it("moves to the backup when the base refuses the connection", async () => {
    const refused = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) });
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValueOnce(refused).mockResolvedValueOnce(imageResponse());
    await expect(generateImage(BOTH, { prompt: "owl" }, { fetchImpl: fetchMock })).resolves.toMatchObject({ provider: "xai" });
  });

  it.each([
    ["a server error, which may already have produced and billed an image", 500],
    ["a refused request, such as a moderation block", 400],
  ])("stays on the base after %s", async (_why, status) => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response("{}", { status }));
    await expect(generateImage(BOTH, { prompt: "owl" }, { fetchImpl: fetchMock })).rejects.toThrow(`OpenAI image generation failed (HTTP ${status}, model ${IMAGE_DEFAULT_MODELS.openai})`);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("stays on the base after a timeout", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    }));
    await expect(generateImage(BOTH, { prompt: "owl" }, { fetchImpl: fetchMock, timeoutMs: 10 })).rejects.toThrow("timed out");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("reports the base's own error when there is no backup", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response("{}", { status: 429 }));
    await expect(generateImage({ imageGen: { key: "openai-secret" } }, { prompt: "owl" }, { fetchImpl: fetchMock }))
      .rejects.toThrow(`OpenAI image generation failed (HTTP 429, model ${IMAGE_DEFAULT_MODELS.openai})`);
  });

  it("uses only the backup when the caller asks for it", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => imageResponse());
    await expect(generateImage(BOTH, { prompt: "owl" }, { slot: "fallback", fetchImpl: fetchMock })).resolves.toMatchObject({ provider: "xai", usedFallback: true });
    expect(fetchMock.mock.calls.map(hostOf)).toEqual(["api.x.ai"]);
  });

  it("says so when the caller asks for a backup that is not set", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    await expect(generateImage({ imageGen: { key: "k" } }, { prompt: "owl" }, { slot: "fallback", fetchImpl: fetchMock }))
      .rejects.toMatchObject({ status: 409, message: "No backup image provider is set" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("what the person learns when a provider fails", () => {
  it("passes a wide Gemini request on as Google's landscape aspect", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => geminiResponse());
    const cfg = { imageGen: { geminiKey: "gemini-secret", primary: { provider: "gemini" as const } } };
    await generateImage(cfg, { prompt: "owl", aspect: "16:9" }, { fetchImpl: fetchMock });
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toMatchObject({ generationConfig: { imageConfig: { aspectRatio: "16:9" } } });
  });

  it("uses the backup when the base has no such model, and never when the base refused the prompt", async () => {
    const answer = (status: number, body: unknown) => vi.fn<typeof fetch>(async (url) => String(url).includes("api.x.ai") ? imageResponse() : new Response(JSON.stringify(body), { status }));
    for (const [status, body] of [[404, {}], [400, { error: { code: "model_not_found" } }], [400, { error: { message: "The model gpt-image-9 does not exist or is not supported." } }]] as const) {
      await expect(generateImage(BOTH, { prompt: "owl" }, { fetchImpl: answer(status, body) })).resolves.toMatchObject({ provider: "xai", usedFallback: true });
    }
    for (const body of [{ error: { code: "moderation_blocked", message: "Your request was rejected by the safety system." } }, { error: { message: "This prompt may violate our content policy." } }]) {
      const fetchMock = answer(400, body);
      await expect(generateImage(BOTH, { prompt: "owl" }, { fetchImpl: fetchMock })).rejects.toThrow("OpenAI image generation failed (HTTP 400");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it("names the model a provider refused, so a wrong model ID is visible", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response("{}", { status: 404 }));
    const cfg = { openrouter: { key: "or-secret" }, imageGen: { primary: { provider: "openrouter" as const, model: "google/not-a-model" } } };
    await expect(generateImage(cfg, { prompt: "owl" }, { fetchImpl: fetchMock })).rejects.toThrow("OpenRouter image generation failed (HTTP 404, model google/not-a-model)");
  });

  it("keeps the base's reason when the backup made the image", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => new URL(String(input)).host === "api.openai.com" ? new Response("{}", { status: 401 }) : imageResponse());
    const made = await generateImage(BOTH, { prompt: "owl" }, { fetchImpl: fetchMock });
    expect(made).toMatchObject({ provider: "xai", usedFallback: true, baseError: `OpenAI image generation failed (HTTP 401, model ${IMAGE_DEFAULT_MODELS.openai})` });
  });

  it("reports both reasons when the base and the backup fail", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => new Response("{}", { status: new URL(String(input)).host === "api.openai.com" ? 402 : 429 }));
    await expect(generateImage(BOTH, { prompt: "owl" }, { fetchImpl: fetchMock })).rejects.toThrow(
      `xAI image generation failed (HTTP 429, model grok-imagine-image-2.0); the base first failed: OpenAI image generation failed (HTTP 402, model ${IMAGE_DEFAULT_MODELS.openai})`,
    );
  });

  it("stops the provider call when the caller cancels, and does not try the backup", async () => {
    const seen: AbortSignal[] = [];
    const fetchMock = vi.fn<typeof fetch>((_input, init) => new Promise((_resolve, reject) => {
      seen.push(init!.signal!);
      init!.signal!.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    }));
    const cancel = new AbortController();
    const pending = generateImage(BOTH, { prompt: "owl" }, { fetchImpl: fetchMock, signal: cancel.signal });
    cancel.abort();
    await expect(pending).rejects.toThrow("Image generation was cancelled");
    expect(seen[0]!.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("brings back the last model typed for Custom when the base or the backup goes back to Custom", () => {
    expect(imageSlots({ imageGen: { customModel: "local/image", primary: { provider: "custom" } } }).primary).toEqual({ provider: "custom", model: "local/image" });
    expect(imageSlots({ imageGen: { customModel: "local/image", primary: { provider: "openai" }, fallback: { provider: "custom" } } }).fallback).toEqual({ provider: "custom", model: "local/image" });
    expect(imageSlots({ imageGen: { customModel: "local/image", primary: { provider: "custom", model: "other/image" } } }).primary.model).toBe("other/image");
  });

  it("never uses an API key that was saved as a model, so it is never sent or shown as one", () => {
    const gateway = { customUrl: "http://127.0.0.1:4000/v1", customApiKey: "my-private-gateway-key" };
    const pasted = imageSlots({ imageGen: { ...gateway, customModel: "my-private-gateway-key", primary: { provider: "custom" } } });
    expect(pasted.primary).toEqual({ provider: "custom", model: "" });
    expect(imageGenerationReady({ imageGen: { ...gateway, customModel: "my-private-gateway-key", primary: { provider: "custom" } } })).toBe(false);
    expect(imageSlots({ imageGen: { ...gateway, primary: { provider: "custom", model: "sk-proj-abcdefghijklmnop" } } }).primary.model).toBe("");
    expect(imageSlots({ openrouter: { key: "or-key" }, imageGen: { primary: { provider: "openrouter", model: "or-key" } } }).primary.model).toBe(IMAGE_DEFAULT_MODELS.openrouter);
  });
});

describe("a Custom gateway that accepts only size auto", () => {
  const CUSTOM = { imageGen: { customUrl: "http://127.0.0.1:4711/v1", customApiKey: "custom-secret", customModel: "vendor/image-model", primary: { provider: "custom" as const } } };
  const sizes = (fetchMock: ReturnType<typeof vi.fn<typeof fetch>>) => fetchMock.mock.calls.map((call) => JSON.parse(String(call[1]?.body)).size);

  it("retries once with size auto when the exact size fails, and makes the image", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => JSON.parse(String(init?.body)).size === "auto" ? imageResponse() : new Response("{}", { status: 502 }));
    await expect(generateImage(CUSTOM, { prompt: "owl", aspect: "16:9" }, { fetchImpl: fetchMock })).resolves.toMatchObject({ provider: "custom", bytes: PNG });
    expect(sizes(fetchMock)).toEqual(["1536x1024", "auto"]);
  });

  it("tries auto only once and reports the exact size's failure", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response("{}", { status: 400 }));
    await expect(generateImage(CUSTOM, { prompt: "owl" }, { fetchImpl: fetchMock })).rejects.toThrow("Custom image generation failed (HTTP 400, model vendor/image-model)");
    expect(sizes(fetchMock)).toEqual(["1024x1024", "auto"]);
  });

  it("keeps the exact size's error when the auto retry cannot connect", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      if (JSON.parse(String(init?.body)).size === "auto") throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
      return new Response("{}", { status: 502 });
    });
    await expect(generateImage(CUSTOM, { prompt: "owl" }, { fetchImpl: fetchMock })).rejects.toThrow("Custom image generation failed (HTTP 502, model vendor/image-model)");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([401, 402, 403, 429])("does not retry when the gateway refuses the key or quota (HTTP %i)", async (status) => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response("{}", { status }));
    await expect(generateImage(CUSTOM, { prompt: "owl" }, { fetchImpl: fetchMock })).rejects.toThrow(`HTTP ${status}`);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("keeps the exact size when it works", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => imageResponse());
    await generateImage(CUSTOM, { prompt: "owl", aspect: "9:16" }, { fetchImpl: fetchMock });
    expect(sizes(fetchMock)).toEqual(["1024x1536"]);
  });

  it("never retries other providers with size auto", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response("{}", { status: 502 }));
    await expect(generateImage({ imageGen: { key: "openai-secret" } }, { prompt: "owl" }, { fetchImpl: fetchMock })).rejects.toThrow("HTTP 502");
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

describe("images on a ModelGo key", () => {
  const MODELGO = { modelgo: { key: "modelgo-secret" } };
  const on = (model: string) => ({ ...MODELGO, imageGen: { primary: { provider: "modelgo" as const, model } } });
  const orb = { bytes: Buffer.from("orb"), mime: "image/png" };
  const make = async (cfg: Parameters<typeof generateImage>[0], request: Parameters<typeof generateImage>[1] = { prompt: "owl" }) => {
    const fake = fakeModelgo();
    const outcome = await generateImage(cfg, request, { fetchImpl: fake.fetch }).catch((error: unknown) => error as Error);
    const sent = fake.requests.filter((each) => each.host === "api.modelgo.ai");
    return { fake, outcome, sent };
  };

  it("makes GPT Image 2 on ModelGo's OpenAI Images API, the protocol the catalog lists for it, without WebP or input_fidelity", async () => {
    const { fake, outcome, sent } = await make(MODELGO, { prompt: "orb gladiators", aspect: "16:9" });
    expect(outcome).toMatchObject({ provider: "modelgo", model: "gpt-image-2", mime: "image/png", bytes: PNG });
    expect(sent).toEqual([{ method: "POST", host: "api.modelgo.ai", path: "/v1/images/generations", keyed: true, body: {
      model: "gpt-image-2", prompt: "orb gladiators", response_format: "b64_json", size: "1536x1024", quality: "auto", n: 1,
    } }]);
    expect(fake.requests.filter((each) => each.host !== "api.modelgo.ai").every((each) => each.host === "modelgo-web-api.modelgo.ai" && !each.keyed)).toBe(true);
    expect(imageProviderKey(MODELGO, "modelgo")).toBe("modelgo-secret");
  });

  it("sends references to its image edits as multipart image[] parts, and refuses them for a model without edits before sending", async () => {
    const { outcome, sent } = await make(MODELGO, { prompt: "orb gladiators", references: [orb, orb] });
    expect(outcome).toMatchObject({ provider: "modelgo", bytes: PNG });
    expect(sent).toEqual([{ method: "POST", host: "api.modelgo.ai", path: "/v1/images/edits", keyed: true, form: [
      ["model", "gpt-image-2"], ["prompt", "orb gladiators"], ["response_format", "b64_json"], ["quality", "auto"], ["n", "1"], ["size", "1024x1024"],
      ["image[]", "image/png 3"], ["image[]", "image/png 3"],
    ] }]);
    const seedream = await make(on("doubao-seedream-5.0-pro"), { prompt: "owl", references: [orb] });
    expect((seedream.outcome as Error).message).toBe("ModelGo does not offer doubao-seedream-5.0-pro on its image edits API, so it cannot make an image from reference images. Leave the references out, or pick another model.");
    expect(seedream.sent).toEqual([]);
  });

  it("makes Nano Banana 2 on ModelGo's Gemini generateContent with a bearer key and the reference inline, as Gemini's own wire", async () => {
    const { outcome, sent } = await make(on("gemini-3.1-flash-image"), { prompt: "orb gladiators", aspect: "16:9", references: [orb] });
    expect(outcome).toMatchObject({ provider: "modelgo", model: "gemini-3.1-flash-image", mime: "image/png", bytes: PNG });
    expect(sent).toEqual([{ method: "POST", host: "api.modelgo.ai", path: "/v1beta/models/gemini-3.1-flash-image:generateContent", keyed: true, body: {
      contents: [{ parts: [{ text: "orb gladiators" }, { inlineData: { mimeType: "image/png", data: orb.bytes.toString("base64") } }] }],
      generationConfig: { responseModalities: ["TEXT", "IMAGE"], imageConfig: { aspectRatio: "16:9" } },
    } }]);
    const big = await make(on("gemini-3.1-flash-image"), { prompt: "owl", references: [{ bytes: Buffer.alloc(8 * 2 ** 20), mime: "image/png" }] });
    expect((big.outcome as Error).message).toContain("ModelGo takes reference images up to 10 MiB in all");
    expect(big.sent).toEqual([]);
  });

  it("refuses a model on none of the APIs images are made with, and tries the OpenAI Images API while the catalog cannot be read", async () => {
    const none = await make(on("wan3.0-video"));
    expect((none.outcome as Error).message).toBe("ModelGo does not offer wan3.0-video on an API images can be made with here (it needs ModelGo's OpenAI Images or Gemini API). Pick another ModelGo model in Settings → AI → Images.");
    expect(none.sent).toEqual([]);
    const fake = fakeModelgo();
    fake.script.catalogStatus = 503;
    await generateImage(on("gemini-3-pro-image"), { prompt: "owl" }, { fetchImpl: fake.fetch }).catch(() => undefined);
    expect(fake.requests.filter((each) => each.method === "POST").map((each) => each.path)).toEqual(["/v1/images/generations"]);
  });

  it("makes a model on the unified image API there, with references inline", async () => {
    const { outcome, sent } = await make(on("unified-image-1"), { prompt: "orb gladiators", aspect: "16:9", references: [orb] });
    expect(outcome).toMatchObject({ provider: "modelgo", model: "unified-image-1", bytes: PNG });
    expect(sent).toEqual([{ method: "POST", host: "api.modelgo.ai", path: "/v1/modelgo/images", keyed: true, body: {
      model: "unified-image-1", prompt: "orb gladiators", response_format: "b64_json", size: "1536x1024", n: 1,
      input_references: [{ type: "image_url", image_url: { url: `data:image/png;base64,${orb.bytes.toString("base64")}` } }],
    } }]);
  });

  it("refuses references over the 10 MiB a request may carry before anything is sent, on either API", async () => {
    const big = { bytes: Buffer.alloc(8 * 2 ** 20), mime: "image/png" };
    const unified = await make(on("unified-image-1"), { prompt: "owl", references: [big] });
    expect((unified.outcome as Error).message).toBe("ModelGo takes reference images up to 10 MiB in all, sent inside the request; these come to 10.7 MiB. Use fewer or smaller images.");
    const edits = await make(MODELGO, { prompt: "owl", references: [big, { bytes: Buffer.alloc(3 * 2 ** 20), mime: "image/png" }] });
    expect((edits.outcome as Error).message).toBe("ModelGo takes reference images up to 10 MiB in all, sent inside the request; these come to 11.0 MiB. Use fewer or smaller images.");
    expect([...unified.sent, ...edits.sent]).toEqual([]);
  });

  it("says why ModelGo refused, from the refusals it documents, and moves on to a backup", async () => {
    const answers: Array<[number, unknown, string]> = [
      [400, { error: { code: "model_protocol_not_offered", message: "not offered" } }, "ModelGo does not offer gpt-image-2 on an API images can be made with here (it needs ModelGo's OpenAI Images or Gemini API). Pick another ModelGo model in Settings → AI → Images."],
      [400, { error: { details: [{ param: "size", code: "unsupported_value", reason: "value is outside the guaranteed enum", allowed: ["1024x1024", "1536x1024"] }] } }, "ModelGo did not take this request for gpt-image-2: size must be one of 1024x1024, 1536x1024."],
      [402, { error: { message: "billing_insufficient" } }, "Your ModelGo balance has run out, so billing stopped this request. Top up in the ModelGo console, then run it again."],
      [500, { error: { message: "Bearer leaked" } }, "ModelGo image generation failed (HTTP 500, model gpt-image-2)"],
    ];
    for (const [status, body, sentence] of answers) {
      const fake = fakeModelgo();
      fake.script.create = { status, body };
      await expect(generateImage(MODELGO, { prompt: "owl" }, { fetchImpl: fake.fetch })).rejects.toThrow(sentence);
    }
    const fake = fakeModelgo();
    fake.script.create = { status: 400, body: { error: { code: "model_protocol_not_offered" } } };
    const both = { ...MODELGO, xai: { key: "xai-secret" }, imageGen: { primary: { provider: "modelgo" as const }, fallback: { provider: "xai" as const } } };
    const xai = vi.fn<typeof fetch>(async () => imageResponse());
    const made = await generateImage(both, { prompt: "owl" }, { fetchImpl: async (input, init) => new URL(String(input)).host === "api.x.ai" ? xai(input, init) : fake.fetch(input, init) });
    expect(made).toMatchObject({ provider: "xai", usedFallback: true, baseError: expect.stringContaining("ModelGo does not offer gpt-image-2") });
  });
});

describe("shapes, sizes and qualities as each provider documents them", () => {
  const openai = { imageGen: { key: "openai-secret", primary: { provider: "openai" as const } } };
  const gemini = (model: string) => ({ imageGen: { geminiKey: "image-key", primary: { provider: "gemini" as const, model } } });
  const xai = { xai: { key: "xai-secret" }, imageGen: { primary: { provider: "xai" as const } } };
  const source = { bytes: PNG, mime: "image/png" };
  const sentJson = async (cfg: Parameters<typeof generateImage>[0], request: Parameters<typeof generateImage>[1], answer = imageResponse) => {
    const fetchMock = vi.fn<typeof fetch>(async () => answer());
    await generateImage(cfg, request, { fetchImpl: fetchMock });
    return JSON.parse(String(fetchMock.mock.calls.at(-1)![1]?.body));
  };

  it.each([
    [undefined, "1K", "1024x1024"],
    ["16:9", "4K", "3840x2160"],
    ["9:16", "4K", "2160x3840"],
    ["1:1", "4K", "2880x2880"],
    ["3:2", undefined, "1536x1024"],
    ["3:1", "4K", "3840x1280"],
    ["3:1", "1K", "1728x576"],
    ["1:3", "2K", "1168x3504"],
  ])("sizes an OpenAI image for %s at %s as %s", async (aspect, resolution, size) => {
    expect((await sentJson(openai, { prompt: "owl", aspect, resolution })).size).toBe(size);
  });

  it("keeps the source's shape on a plain edit when none is asked", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => imageResponse());
    await generateImage({ imageGen: { key: "openai-secret", primary: { provider: "openai", model: "gpt-image-2" } } }, { prompt: "blue", edit: { image: source } }, { fetchImpl: fetchMock });
    expect((fetchMock.mock.calls[0]![1]!.body as FormData).get("size")).toBe("auto");
    expect(await sentJson(xai, { prompt: "blue", edit: { image: source } })).not.toHaveProperty("aspect_ratio");
    expect((await sentJson(gemini("gemini-2.5-flash-image"), { prompt: "blue", edit: { image: source } }, geminiResponse)).generationConfig).not.toHaveProperty("imageConfig");
  });

  it("asks for the shape of an OpenAI edit that names only a resolution, and for neither on one that keeps the input's size", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => imageResponse());
    const edit = (model: string, request: { aspect?: string; resolution?: string }) =>
      generateImage({ imageGen: { key: "openai-secret", primary: { provider: "openai", model } } }, { prompt: "blue", edit: { image: source }, ...request }, { fetchImpl: fetchMock });
    await expect(edit("gpt-image-2", { resolution: "2K" })).rejects.toThrow("needs an aspect too");
    await expect(edit("gpt-image-2.6-flare", { resolution: "2K" })).rejects.toThrow("Omit resolution");
    expect(fetchMock).not.toHaveBeenCalled();
    await edit("gpt-image-2", { aspect: "3:2", resolution: "2K" });
    expect((fetchMock.mock.calls[0]![1]!.body as FormData).get("size")).toBe("2496x1664");
  });

  it("sends xAI one source as image and several as images", async () => {
    const one = await sentJson(xai, { prompt: "blue", references: [source] });
    expect(one).toHaveProperty("image.url");
    expect(one).not.toHaveProperty("images");
    expect((await sentJson(xai, { prompt: "blue", references: [source, source] })).images).toHaveLength(2);
  });

  it("puts Gemini's seed in generationConfig, not imageConfig, and refuses a quality it has no field for", async () => {
    const body = await sentJson(gemini("gemini-3-pro-image"), { prompt: "owl", params: { seed: 7 } }, geminiResponse);
    expect(body.generationConfig).toMatchObject({ seed: 7, imageConfig: { aspectRatio: "1:1" } });
    expect(body.generationConfig.imageConfig).not.toHaveProperty("seed");
    await expect(generateImage(gemini("gemini-3-pro-image"), { prompt: "owl", params: { quality: "high" } }, { fetchImpl: vi.fn<typeof fetch>() })).rejects.toThrow("takes no quality choice");
    expect((await sentJson(gemini("gemini-3-pro-image"), { prompt: "owl", params: { quality: "auto" } }, geminiResponse)).generationConfig).not.toHaveProperty("quality");
  });

  it.each([
    ["gemini-nano-banana-3", "21:9", "8K"],
    ["gemini-nano-banana-2.1", "1:8", "4K"],
    ["gemini-3.1-flash-image-preview", "4:1", "512"],
    ["gemini-9-future-image", "7:5", "2K"],
  ])("asks %s for %s at %s", async (model, aspect, resolution) => {
    expect((await sentJson(gemini(model), { prompt: "owl", aspect, resolution }, geminiResponse)).generationConfig.imageConfig).toEqual({ aspectRatio: aspect, imageSize: resolution });
  });

  it("refuses a quality xAI does not take before any request", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    await expect(generateImage(xai, { prompt: "owl", params: { quality: "high" } }, { fetchImpl: fetchMock })).rejects.toThrow("It takes: auto, low, medium.");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
