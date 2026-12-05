// The answer is a verdict, never the key and never the vendor's body; nothing here makes an image.
import { z } from "zod";

import { IMAGE_DEFAULT_MODELS, IMAGE_MODEL_CHOICES, IMAGE_PROVIDERS, type ImageProvider, type ImageProviderTest } from "../../shared/image-generation.ts";
import { avatarGenerationRequestSchema, generateAvatarImage } from "../avatar-image.ts";
import { parseBotProfilePatch } from "../bot-profile.ts";
import { createOpenRouterModelCatalog } from "../decider/openrouter-models.ts";
import { higgsfieldReady } from "../higgsfield-mcp.ts";
import { customImageUrl, imageProviderKey, imageSlotConfigured, imageSlots, type ImageCredentials } from "../image-generation.ts";
import { modelgoCatalog, modelgoImageApi, modelgoModels, modelgoOffers } from "../modelgo-media.ts";
import { checkProviderKey, type ProviderKeyKind } from "../provider-key-check.ts";
import { PASS, type RouteHandler } from "./table.ts";

export const GEMINI_OPENAI_BASE = "https://generativelanguage.googleapis.com/v1beta/openai";
const testSchema = z.object({ provider: z.enum(IMAGE_PROVIDERS) });

/** Every openaiCompat target carries its own URL: without one, the key check would fall back to OpenRouter. */
function keyCheckTarget(cfg: ImageCredentials, provider: Exclude<ImageProvider, "higgsfield" | "chatgpt">): { provider: ProviderKeyKind; url?: string } | null {
  if (provider === "gemini") return { provider: "openaiCompat", url: GEMINI_OPENAI_BASE };
  if (provider === "custom") {
    const url = customImageUrl(cfg);
    return url ? { provider: "openaiCompat", url } : null;
  }
  return { provider };
}

/** OpenRouter answers 404 for a model ID it does not have; its catalog needs no key. */
async function openrouterHasModel(model: string, fetchImpl: typeof fetch): Promise<boolean | null> {
  const [vendor, ...slug] = model.split("/");
  if (!vendor || slug.length === 0) return false;
  const url = `https://openrouter.ai/api/v1/models/${encodeURIComponent(vendor)}/${slug.map(encodeURIComponent).join("/")}/endpoints`;
  try {
    const response = await fetchImpl(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000), redirect: "error" });
    await response.body?.cancel().catch(() => undefined);
    return response.status === 404 ? false : response.ok ? true : null;
  } catch {
    return null;
  }
}

export async function testImageProvider(cfg: ImageCredentials, provider: ImageProvider, fetchImpl: typeof fetch = fetch): Promise<ImageProviderTest> {
  if (provider === "higgsfield") return higgsfieldReady() ? { ok: true, check: "authentication" } : { ok: false, reason: "not_connected" };
  if (provider === "chatgpt") return imageSlotConfigured(cfg, { provider, model: IMAGE_DEFAULT_MODELS.chatgpt }) ? { ok: true, check: "authentication" } : { ok: false, reason: "not_connected" };
  const target = keyCheckTarget(cfg, provider);
  if (!target) return { ok: false, reason: "no_url" };
  const key = imageProviderKey(cfg, provider);
  if (!key) return { ok: false, reason: "no_key" };
  const verdict = await checkProviderKey({ ...target, key }, fetchImpl);
  if (!verdict.ok) return verdict;
  if (provider === "openrouter") {
    const { primary, fallback } = imageSlots(cfg);
    for (const slot of [primary, fallback]) {
      if (slot?.provider !== provider) continue;
      const found = await openrouterHasModel(slot.model, fetchImpl);
      if (found === false) return { ok: false, reason: "model_missing", model: slot.model };
      // A 5xx, a timeout or no network leaves the model unchecked: never answer that it is there.
      if (found === null) return { ok: false, reason: "unreachable" };
    }
  }
  if (provider === "modelgo") {
    const { primary, fallback } = imageSlots(cfg);
    const listed = await modelgoModels(fetchImpl, key, "image");
    if (!listed) return { ok: false, reason: "unreachable" };
    for (const slot of [primary, fallback]) {
      if (slot?.provider !== provider) continue;
      if (!listed.includes(slot.model)) return { ok: false, reason: "model_missing", model: slot.model };
      const offer = await modelgoOffers(fetchImpl, key, slot.model, ["modelgo_images", "openai_images", "gemini_generate_content_managed"]);
      if (offer === "protocol_missing") return { ok: false, reason: "protocol_missing", model: slot.model };
      if (offer !== "offered") return { ok: false, reason: offer };
    }
  }
  return { ok: true, check: verdict.check, ...(verdict.freeTier !== undefined ? { freeTier: verdict.freeTier } : {}) };
}

/** The image models `key` may call on ModelGo, in its order: only those offered on an API images are made with here, or all of
 * them while the catalog cannot be read. null when ModelGo could not be asked. */
export async function modelgoImageModels(fetchImpl: typeof fetch, key: string): Promise<string[] | null> {
  const [listed, catalog] = await Promise.all([modelgoModels(fetchImpl, key, "image"), modelgoCatalog(fetchImpl)]);
  return listed?.filter((id) => {
    const listing = catalog?.get(id);
    return !catalog || Boolean(listing && modelgoImageApi(listing));
  }) ?? null;
}

export function createImageSettingsRoutes(deps: { config: () => ImageCredentials; fetch?: typeof fetch }): RouteHandler {
  const models = createOpenRouterModelCatalog({ fetch: deps.fetch, output: "image", curated: IMAGE_MODEL_CHOICES.openrouter });
  return async ({ req, res, path, method, json, readBody }) => {
    if (method === "POST" && path === "/api/bot-defaults/avatar") {
      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { error: "avatar preview must be a JSON object" });
      const profile = parseBotProfilePatch(body.profile, true);
      if (!profile.ok) return json(res, 400, { error: profile.error });
      const checked = avatarGenerationRequestSchema.safeParse({ prompt: body.prompt });
      if (!checked.success) return json(res, 400, { error: checked.error.message });
      const generated = await generateAvatarImage(deps.config(), {
        name: profile.patch.name ?? "", title: profile.patch.title ?? "", description: profile.patch.description ?? "",
      }, checked.data.prompt, deps.fetch);
      return json(res, 200, { dataUrl: `data:${generated.mime};base64,${generated.bytes.toString("base64")}` });
    }
    if (path === "/api/images/openrouter-models" && method === "GET") {
      res.setHeader("cache-control", "no-store");
      return json(res, 200, await models.load());
    }
    if (path === "/api/images/modelgo-models" && method === "GET") {
      res.setHeader("cache-control", "no-store");
      const usable = await modelgoImageModels(deps.fetch ?? fetch, imageProviderKey(deps.config(), "modelgo"));
      return json(res, 200, usable
        ? { source: "modelgo", models: usable.map((id) => ({ id, name: id, group: id === IMAGE_DEFAULT_MODELS.modelgo ? "recommended" : "more" })) }
        : { source: "builtin", models: [] });
    }
    if (path !== "/api/images/test" || method !== "POST") return PASS;
    const parsed = testSchema.safeParse(await readBody(req, 8192));
    if (!parsed.success) return json(res, 400, { error: `provider must be one of ${IMAGE_PROVIDERS.join(", ")}` });
    res.setHeader("cache-control", "no-store");
    return json(res, 200, await testImageProvider(deps.config(), parsed.data.provider, deps.fetch));
  };
}
