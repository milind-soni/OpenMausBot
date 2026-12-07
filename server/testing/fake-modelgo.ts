import { MODELGO_API, MODELGO_CATALOG_URL, MODELGO_HOST } from "../modelgo-media.ts";

/** ModelGo's image and video APIs and the public catalog, as their docs and the catalog read on 2026-12-02 describe them,
 * answered in process: no request leaves the test. */
export type FakeModelgoStep =
  | { status: "queued" | "in_progress" | "completed" | "failed"; error?: { code: string; message: string }; billing?: { status: string; amount?: string; currency?: string } }
  | { http: number; retryAfter?: number };

export interface FakeModelgo {
  /** Answers `api.modelgo.ai` and `modelgo-web-api.modelgo.ai` over https, and refuses every other address. */
  fetch: typeof fetch;
  /** Every request, with the host as written and whether it carried a key; a multipart body as its fields, a file as `<type> <bytes>`. */
  requests: Array<{ method: string; host: string; path: string; keyed: boolean; idempotencyKey?: string; body?: Record<string, unknown>; form?: Array<[string, string]> }>;
  script: {
    /** The key's `GET /v1/models` rows. */
    models: Array<{ id: string; output_modalities: string[] }>;
    /** How a clip's create or an image generation is answered: 202 (unified clips) or 200, else this status with this error body. */
    create: { status: number; body?: unknown };
    /** Whether a unified create answered with a 5xx made its task anyway, so the lookup by Idempotency-Key finds it. */
    createdAnyway: boolean;
    /** The field a content generation create names its task in. */
    taskField: "id" | "task_id";
    /** What each poll of the task answers; the last one repeats. */
    steps: FakeModelgoStep[];
    /** Where the finished task says its clip is, and whether in `outputs` (with `metadata.url`) or in `metadata.url` alone. */
    clipUrl: string;
    clipIn: "outputs" | "metadata";
    /** The length the finished task reports in `metadata.duration`. */
    duration: number;
    contentStatus: number;
    endpoints: { status: number; body: unknown };
    catalogStatus: number;
  };
}

export const MODELGO_TASK = "gw_b82e2f02-730b-4c62-a31d-f3955e84d0ad";
export const MODELGO_CLIP_URL = `${MODELGO_API}/videos/${MODELGO_TASK}/content`;
export const FAKE_MODELGO_CLIP = Buffer.from("fake modelgo mp4 bytes");
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

const second = (label_en: string, price: string) => ({ label_en, price, unit_en: "s", bucket: "video_seconds" });
const token = (label_en: string, price: string) => ({ label_en, price, unit_en: "M", bucket: "output" });
/** Rows of https://modelgo-web-api.modelgo.ai/api/v1/catalog/models as read on 2026-12-02, cut to the fields read here, and two
 * made-up models on the unified APIs, which no listed model offered that day. */
export const MODELGO_CATALOG_ROWS = [
  { model_id: "veo-3.1-lite", slug: "veo-3.1-lite", name: "Google: Veo 3.1 Lite", output_modalities: ["video"], protocols: ["content_generation", "openai_video", "veo_predict_long_running"], price_tiers: [
    second("720P · With audio", "0.0508"), second("720P · No audio", "0.0305"), second("1080P · With audio", "0.0812"), second("1080P · No audio", "0.0508"),
  ] },
  { model_id: "minimax-h3", slug: "minimax-h3", name: "MiniMax: MiniMax H3", output_modalities: ["video"], protocols: ["openai_video", "content_generation"], price_tiers: [
    second("Text to video · 768P", "0.0758"), second("Text to video · 2K", "0.1212"), second("Image to video · 768P", "0.0758"), second("Image to video · 2K", "0.1212"),
    second("Video to video · 768P", "0.0758"), second("Video to video · 2K", "0.1212"),
    ...["Text to video", "Image to video", "Video to video"].map((label_en) => ({ label_en, price: "0.0303", unit_en: "image", bucket: "image_input" })),
  ] },
  { model_id: "wan2.7-t2v", slug: "wan2.7-t2v", name: "wan2.7-t2v", output_modalities: ["video"], protocols: ["openai_video", "content_generation"], price_tiers: ["Text to video", "Image to video"].flatMap((mode) => [
    second(`${mode} · 720P · With audio`, "0.0909"), second(`${mode} · 720P · No audio`, "0.0909"), second(`${mode} · 1080P · With audio`, "0.1515"), second(`${mode} · 1080P · No audio`, "0.1515"),
  ]) },
  { model_id: "heygen-video-1", name: "HeyGen: HeyGen Video", output_modalities: ["video"], protocols: ["content_generation", "openai_video"], price_tiers: [second("480P", "0.0203"), second("768P", "0.0365"), second("2K", "0.1015")] },
  { model_id: "doubao-seedance-2.0", slug: "doubao-seedance-2.0", name: "ByteDance: Doubao-Seedance-2.0", output_modalities: ["video"], protocols: ["content_generation", "openai_video"], price_tiers: [
    token("Text to video · 480P", "5.7848"), token("Text to video · 720P", "5.7848"), token("Text to video · 1080P", "6.4136"), token("Text to video · 4K", "3.2697"),
    token("Image to video · 480P", "5.7848"), token("Image to video · 720P", "5.7848"), token("Image to video · 1080P", "6.4136"), token("Image to video · 4K", "3.2697"),
  ] },
  { model_id: "wan3.0-video", name: "Alibaba: Wan 3.0", output_modalities: ["video"], protocols: ["dashscope_video_synthesis"], price_tiers: [second("480P", "0.0245"), second("720P", "0.0491"), second("1080P", "0.0982")] },
  { model_id: "unified-video-1", name: "Made up: Unified Video", output_modalities: ["video"], protocols: ["modelgo_videos", "content_generation"], price_tiers: [second("720P", "0.05")] },
  { model_id: "gpt-image-2", slug: "gpt-image-2", name: "OpenAI: GPT-Image-2", output_modalities: ["image"], protocols: ["openai_images", "openai_images_edits"], price_tiers: [
    { label_en: "Image input", price: "6.72", unit_en: "M", bucket: "image_input" }, { label_en: "Image output", price: "25.2", unit_en: "M", bucket: "image_output" },
  ] },
  { model_id: "doubao-seedream-5.0-pro", slug: "doubao-seedream-5.0-pro", name: "ByteDance: Doubao-Seedream-5.0-Pro", output_modalities: ["image"], protocols: ["openai_images", "ark_images_generations"], price_tiers: [] },
  { model_id: "gemini-3-pro-image", slug: "gemini-3-pro-image", name: "Google: Gemini 3 Pro Image", output_modalities: ["text", "image"], protocols: ["gemini_generate_content_managed", "gemini_interactions_managed"], price_tiers: [] },
  { model_id: "gemini-3.1-flash-image", slug: "gemini-3.1-flash-image", name: "Google: Nano Banana 2", output_modalities: ["text", "image"], protocols: ["gemini_generate_content_managed", "gemini_interactions_managed"], price_tiers: [] },
  { model_id: "unified-image-1", name: "Made up: Unified Image", output_modalities: ["image"], protocols: ["modelgo_images", "openai_images"], price_tiers: [] },
];
const CATALOG_PAGE = 4;

export function fakeModelgo(): FakeModelgo {
  const requests: FakeModelgo["requests"] = [];
  const script: FakeModelgo["script"] = {
    models: [
      { id: "deepseek-flash", output_modalities: ["text"] },
      ...MODELGO_CATALOG_ROWS.map((row) => ({ id: row.model_id, output_modalities: row.output_modalities })),
    ],
    create: { status: 202 }, createdAnyway: false, taskField: "id",
    steps: [{ status: "completed", billing: { status: "settled", amount: "0.3048", currency: "USD" } }],
    clipUrl: MODELGO_CLIP_URL, clipIn: "outputs", duration: 6, contentStatus: 200,
    endpoints: { status: 200, body: { data: { id: "veo-3.1-lite", endpoints: [{ protocol: "content_generation" }, { protocol: "openai_video" }] } } },
    catalogStatus: 200,
  };
  const created = new Set<string>();
  let polled = 0;
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const task = (status: string, extra: Record<string, unknown> = {}) => ({
    id: MODELGO_TASK, object: "video", model: "veo-3.1-lite", status, created_at: 1794909756, polling_url: `/v1/videos/${MODELGO_TASK}`,
    parameters: { aspect_ratio: "16:9", duration: 6, resolution: "720p" }, outputs: [], billing: { status: "reserved" }, ...extra,
  });
  const image = (model: unknown) => json(200, {
    id: "gw_0c5d2e8a-7f41-4b6e-9a3d-58e1f2c47b90", object: "image.generation", created: 1795395612, model,
    data: [{ index: 0, b64_json: PNG_1X1, content_type: "image/png", width: 1, height: 1 }], usage: { image_count: 1 },
  });

  const answer = async (input: Parameters<typeof fetch>[0], init: RequestInit | undefined): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    const form = init?.body instanceof FormData
      ? [...init.body.entries()].map(([name, value]): [string, string] => [name, typeof value === "string" ? value : `${value.type} ${value.size}`])
      : undefined;
    const idempotencyKey = headers.get("idempotency-key") ?? undefined;
    const keyed = headers.has("authorization");
    requests.push({ method, host: url.host, path: `${url.pathname}${url.search}`, keyed, ...(idempotencyKey ? { idempotencyKey } : {}), ...(body ? { body } : {}), ...(form ? { form } : {}) });
    if (url.protocol !== "https:") throw new TypeError("fetch failed");

    if (`${url.origin}${url.pathname}` === MODELGO_CATALOG_URL) {
      if (script.catalogStatus !== 200) return json(script.catalogStatus, {});
      const from = Number(url.searchParams.get("cursor") ?? 0);
      const items = MODELGO_CATALOG_ROWS.slice(from, from + CATALOG_PAGE);
      const more = from + CATALOG_PAGE < MODELGO_CATALOG_ROWS.length;
      return json(200, { code: 0, msg: "ok", data: { items, has_more: more, next_cursor: more ? String(from + CATALOG_PAGE) : "" } });
    }
    if (url.host !== MODELGO_HOST) throw new TypeError("fetch failed");
    if (url.pathname === `/v1/videos/${MODELGO_TASK}/content`) {
      return new Response(script.contentStatus === 200 ? new Uint8Array(FAKE_MODELGO_CLIP) : "", { status: script.contentStatus, headers: { "content-type": "video/mp4" } });
    }
    if (!keyed) return json(401, { error: { message: "unauthorized", code: 401 } });
    if (method === "GET" && url.pathname === "/v1/models") return json(200, { object: "list", data: script.models });
    if (method === "GET" && (url.pathname === "/v1/models/endpoints" || /^\/v1\/models\/[^/]+\/endpoints$/.test(url.pathname))) return json(script.endpoints.status, script.endpoints.body);
    if (method === "POST" && url.pathname === "/v1/modelgo/videos") {
      polled = 0;
      if (script.create.status === 202) {
        if (idempotencyKey) created.add(idempotencyKey);
        return json(202, task("queued"));
      }
      if (script.create.status >= 500 && script.createdAnyway && idempotencyKey) created.add(idempotencyKey);
      return json(script.create.status, script.create.body ?? { error: { message: "No channel can take the request right now", code: script.create.status } });
    }
    if (method === "GET" && url.pathname === "/v1/modelgo/videos") {
      return created.has(url.searchParams.get("idempotency_key") ?? "") ? json(200, task("queued")) : json(404, { error: { message: "task not found", code: "task_not_found" } });
    }
    if (method === "POST" && url.pathname === "/v1/content_generation/tasks") {
      polled = 0;
      if (script.create.status !== 202 && script.create.status !== 200) return json(script.create.status, script.create.body ?? { error: { message: "upstream failed", code: script.create.status } });
      return json(200, { [script.taskField]: MODELGO_TASK, model: body?.model, status: "queued" });
    }
    if (method === "GET" && url.pathname === `/v1/videos/${MODELGO_TASK}`) {
      const next = script.steps[Math.min(polled, script.steps.length - 1)]!;
      polled += 1;
      if ("http" in next) return json(next.http, {}, next.retryAfter ? { "retry-after": String(next.retryAfter) } : {});
      const done = next.status === "completed";
      return json(200, task(next.status, {
        ...(done ? { progress: 100, metadata: { url: script.clipUrl, duration: script.duration, resolution: "720p" } } : {}),
        ...(done && script.clipIn === "outputs" ? { outputs: [{ index: 0, url: script.clipUrl, content_type: "video/mp4", expires_at: 1795169071 }] } : {}),
        ...(next.billing ? { billing: next.billing } : {}),
        ...(next.error ? { error: next.error } : {}),
      }));
    }
    if (method === "POST" && /^\/v1beta\/models\/[^/:]+:generateContent$/.test(url.pathname)) {
      if (script.create.status !== 202 && script.create.status !== 200) return json(script.create.status, script.create.body ?? {});
      return json(200, { candidates: [{ content: { role: "model", parts: [{ text: "Here it is." }, { inlineData: { mimeType: "image/png", data: PNG_1X1 } }] }, finishReason: "STOP" }], usageMetadata: { totalTokenCount: 1698 } });
    }
    if (method === "POST" && ["/v1/modelgo/images", "/v1/images/generations", "/v1/images/edits"].includes(url.pathname)) {
      if (script.create.status !== 202 && script.create.status !== 200) return json(script.create.status, script.create.body ?? {});
      return image(body?.model ?? form?.find(([name]) => name === "model")?.[1]);
    }
    return json(404, { error: { message: "not found", code: 404 } });
  };

  return { requests, script, fetch: (input, init) => answer(input, init) };
}
