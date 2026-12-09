import { describe, expect, it } from "vitest";

import { modelgoCatalog, modelgoImageApi, modelgoModels, modelgoOffers, modelgoRate, modelgoRefusal, modelgoVideoApi, parseModelgoTier } from "./modelgo-media.ts";
import { fakeModelgo, MODELGO_CATALOG_ROWS } from "./testing/fake-modelgo.ts";

const KEY = "modelgo-secret-key";
const tiersOf = (id: string) => MODELGO_CATALOG_ROWS.find((row) => row.model_id === id)!.price_tiers.flatMap((tier) => parseModelgoTier(tier) ?? []);
const rate = (id: string, resolution: string, audio: boolean | null = null, imageToVideo = false) => modelgoRate(tiersOf(id), { resolution, audio, imageToVideo });

describe("pricing a clip from the catalog's tiers", () => {
  it("picks Veo 3.1 Lite's rate by size, then sound, taking the dearer sound when the model chooses", () => {
    expect([rate("veo-3.1-lite", "720p"), rate("veo-3.1-lite", "720p", false), rate("veo-3.1-lite", "1080p", true), rate("veo-3.1-lite", "1080P", false)]).toEqual([0.0508, 0.0305, 0.0812, 0.0508]);
    expect(rate("veo-3.1-lite", "480p")).toBeNull();
  });

  it("picks MiniMax H3's text or image to video rate, and leaves its charge per input image out", () => {
    expect([rate("minimax-h3", "768p"), rate("minimax-h3", "2k", null, true)]).toEqual([0.0758, 0.1212]);
    expect(tiersOf("minimax-h3").map((tier) => tier.resolution)).toEqual(["768p", "2k", "768p", "2k", "768p", "2k"]);
  });

  it("prices Wan 2.7 and HeyGen Video by size, with and without sound", () => {
    expect([rate("wan2.7-t2v", "720p", true), rate("wan2.7-t2v", "1080p", false, true)]).toEqual([0.0909, 0.1515]);
    expect([rate("heygen-video-1", "480p"), rate("heygen-video-1", "768p"), rate("heygen-video-1", "2k")]).toEqual([0.0203, 0.0365, 0.1015]);
  });

  it("never prices Seedance, whose tiers are per million tokens, or a tier whose label it cannot read", () => {
    expect(rate("doubao-seedance-2.0", "720p")).toBeNull();
    expect(tiersOf("doubao-seedance-2.0")[1]).toEqual({ mode: "text", resolution: "720p", usdPerSecond: null });
    expect(modelgoRate([parseModelgoTier({ label_en: "720P · Draft", price: "0.01", unit_en: "s" })!, parseModelgoTier({ label_en: "720P", price: "0.05", unit_en: "s" })!], { resolution: "720p", audio: null, imageToVideo: false })).toBeNull();
    expect(parseModelgoTier({ label_en: "720P", price: "", unit_en: "s" })).toBeNull();
  });
});

describe("reading ModelGo", () => {
  it("reads every page of the catalog without the key, and keeps it an hour", async () => {
    const fake = fakeModelgo();
    const listings = await modelgoCatalog(fake.fetch);
    expect([...listings!.keys()]).toEqual(MODELGO_CATALOG_ROWS.map((row) => row.model_id));
    expect(listings!.get("veo-3.1-lite")).toMatchObject({ name: "Google: Veo 3.1 Lite", protocols: ["content_generation", "openai_video", "veo_predict_long_running"] });
    await modelgoCatalog(fake.fetch);
    expect(fake.requests.map((request) => [request.host, request.path, request.keyed])).toEqual([
      ["modelgo-web-api.modelgo.ai", "/api/v1/catalog/models?page_size=50", false],
      ["modelgo-web-api.modelgo.ai", "/api/v1/catalog/models?page_size=50&cursor=4", false],
      ["modelgo-web-api.modelgo.ai", "/api/v1/catalog/models?page_size=50&cursor=8", false],
    ]);
    const down = fakeModelgo();
    down.script.catalogStatus = 500;
    expect(await modelgoCatalog(down.fetch)).toBeNull();
  });

  it("picks the API each model is offered on from the catalog, and none for a model only on another API", async () => {
    const listings = (await modelgoCatalog(fakeModelgo().fetch))!;
    expect(["veo-3.1-lite", "heygen-video-1", "doubao-seedance-2.0", "unified-video-1", "wan3.0-video", "not-listed"].map((id) => modelgoVideoApi(listings.get(id))))
      .toEqual(["content_generation", "content_generation", "content_generation", "modelgo_videos", null, null]);
    expect(["gpt-image-2", "doubao-seedream-5.0-pro", "unified-image-1", "gemini-3.1-flash-image", "wan3.0-video"].map((id) => modelgoImageApi(listings.get(id)!)))
      .toEqual(["openai_images", "openai_images", "modelgo_images", "gemini_generate_content_managed", null]);
  });

  it("lists the key's models that make images or clips", async () => {
    const fake = fakeModelgo();
    expect(await modelgoModels(fake.fetch, KEY, "video")).toEqual(["veo-3.1-lite", "minimax-h3", "wan2.7-t2v", "heygen-video-1", "doubao-seedance-2.0", "wan3.0-video", "unified-video-1"]);
    expect(await modelgoModels(fake.fetch, KEY, "image")).toEqual(["gpt-image-2", "doubao-seedream-5.0-pro", "gemini-3-pro-image", "gemini-3.1-flash-image", "unified-image-1"]);
    expect(await modelgoModels(fake.fetch, "", "image")).toBeNull();
    expect(fake.requests.map((request) => `${request.host}${request.path} ${request.keyed}`)).toEqual(["api.modelgo.ai/v1/models true", "api.modelgo.ai/v1/models true"]);
  });

  it("says whether a model is offered on one of the APIs asked about, asking by query when its id has a slash", async () => {
    const fake = fakeModelgo();
    const clips = ["modelgo_videos", "content_generation"];
    expect(await modelgoOffers(fake.fetch, KEY, "veo-3.1-lite", clips)).toBe("offered");
    expect(await modelgoOffers(fake.fetch, KEY, "google/veo", ["modelgo_images", "openai_images"])).toBe("protocol_missing");
    fake.script.endpoints = { status: 503, body: {} };
    expect(await modelgoOffers(fake.fetch, KEY, "veo-3.1-lite", clips)).toBe("unreachable");
    fake.script.endpoints = { status: 404, body: {} };
    expect(await modelgoOffers(fake.fetch, KEY, "veo-3.1-lite", clips)).toBe("unexpected");
    expect(fake.requests.map((request) => request.path)).toEqual([
      "/v1/models/veo-3.1-lite/endpoints", "/v1/models/endpoints?model=google%2Fveo", "/v1/models/veo-3.1-lite/endpoints", "/v1/models/veo-3.1-lite/endpoints",
    ]);
  });
});

describe("what ModelGo's refusals say", () => {
  it("names a model the API asked does not offer, and a balance that ran out", () => {
    const notOffered = JSON.stringify({ error: { code: "model_protocol_not_offered", message: "model does not offer modelgo_videos" } });
    expect(modelgoRefusal(400, notOffered, "wan3.0-video", "video")).toBe("ModelGo does not offer wan3.0-video on an API clips can be made with here (it needs ModelGo's task API). Pick another ModelGo model in Settings → AI → Video generation.");
    expect(modelgoRefusal(400, notOffered, "gemini-3-pro-image", "image")).toBe("ModelGo does not offer gemini-3-pro-image on an API images can be made with here (it needs ModelGo's OpenAI Images or Gemini API). Pick another ModelGo model in Settings → AI → Images.");
    expect(modelgoRefusal(402, JSON.stringify({ error: { metadata: { error_class: "billing_insufficient" } } }), "veo-3.1-lite", "video")).toContain("Your ModelGo balance has run out");
  });

  it("names each refused field with the values it takes, from either API's error shape", () => {
    const video = { error: { code: 400, message: "Parameter 'duration'", metadata: { admission_code: "unsupported_value", admission_problems: [
      { param: "duration", code: "unsupported_value", reason: "value is outside the guaranteed numeric range" },
      { param: "resolution", code: "unsupported_value", reason: "value is outside the guaranteed enum", allowed: ["720p", "1080p"] },
    ] } } };
    expect(modelgoRefusal(400, JSON.stringify(video), "veo-3.1-lite", "video")).toBe("ModelGo did not take this request for veo-3.1-lite: duration: value is outside the guaranteed numeric range; resolution must be one of 720p, 1080p.");
    const image = { error: { details: [{ param: "size", code: "unsupported_value", reason: "value is outside the guaranteed enum", allowed: ["1024x1024", "1536x1024"] }], message: "Parameter 'size'", code: "unsupported_value" } };
    expect(modelgoRefusal(400, JSON.stringify(image), "gpt-image-2", "image")).toBe("ModelGo did not take this request for gpt-image-2: size must be one of 1024x1024, 1536x1024.");
    expect(modelgoRefusal(400, JSON.stringify({ error: { message: "something else" } }), "gpt-image-2", "image")).toBeUndefined();
    expect(modelgoRefusal(400, "<html>", "gpt-image-2", "image")).toBeUndefined();
  });
});
