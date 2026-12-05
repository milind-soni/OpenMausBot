import { z } from "zod";
import { IMAGE_COMPLEXITIES, IMAGE_PROVIDERS, looksLikeApiKey, normalizeImageGenerationUrl, type ImageGenerationConfig } from "../shared/image-generation.ts";

const imageModelIdSchema = z.string().trim().max(200).refine(
  (value) => !["\r", "\n", "\0"].some((character) => value.includes(character)),
  "Use a model ID without control characters",
);
const imageSlotSchema = z.object({ provider: z.enum(IMAGE_PROVIDERS), model: imageModelIdSchema.optional() }).strict();
// Stored configs keep loading; only a new save is refused, so a pasted key is never kept as a model.
const savedModelIdSchema = imageModelIdSchema.refine((value) => !looksLikeApiKey(value), "This looks like an API key, not a model ID: paste the key in the key field instead");
const savedImageSlotSchema = z.object({ provider: z.enum(IMAGE_PROVIDERS), model: savedModelIdSchema.optional() }).strict();
export const imageGenConfigSchema = z.object({
  primary: imageSlotSchema.optional(),
  fallback: imageSlotSchema.optional(),
  maxPerTurn: z.number().int().min(1).max(10).optional(),
  complexity: z.enum(IMAGE_COMPLEXITIES).optional(),
  chatgptQuality: z.enum(IMAGE_COMPLEXITIES).optional(),
  provider: z.enum(["openai", "xai", "custom"]).optional(),
  key: z.string().optional(),
  geminiKey: z.string().optional(),
  customApiKey: z.string().optional(),
  customUrl: z.string().trim().max(2048).transform((value, ctx) => {
    if (!value) return "";
    try { return normalizeImageGenerationUrl(value); } catch (error) {
      ctx.addIssue({ code: "custom", message: (error as Error).message });
      return z.NEVER;
    }
  }).optional(),
  customModel: imageModelIdSchema.optional(),
});
/** On disk the ChatGPT sign-in is chosen under its own key, never as a slot's provider: the release before it parses a
 * slot strictly and would start on a config.json naming it with defaults, but drops a key it does not know. */
const storedChatgptChoiceSchema = z.object({ slot: z.enum(["primary", "fallback"]), model: imageModelIdSchema.optional() }).strict();
export const storedImageGenSchema = imageGenConfigSchema.extend({ chatgpt: storedChatgptChoiceSchema.optional() })
  .transform(({ chatgpt, ...cfg }) => chatgpt ? { ...cfg, [chatgpt.slot]: { provider: "chatgpt" as const, ...chatgpt.model ? { model: chatgpt.model } : {} } } : cfg);

/** A patch from an older client names one `provider`; it becomes the base, so only `primary` decides it. */
/** `primary: null` (with `provider: null`) clears the person's base: Settings show Automatic again. */
export const imageGenPatchSchema = imageGenConfigSchema.extend({
  primary: savedImageSlotSchema.nullable().optional(), fallback: savedImageSlotSchema.nullable().optional(), customModel: savedModelIdSchema.optional(),
  provider: imageGenConfigSchema.shape.provider.unwrap().nullable().optional(),
})
  .transform(({ provider, customModel, ...patch }) => {
    const typed = [patch.primary, patch.fallback].find((slot) => slot?.provider === "custom" && slot.model)?.model;
    const remembered = typed ?? (provider && provider !== "custom" ? undefined : customModel);
    const next = { ...remembered === undefined ? patch : { ...patch, customModel: remembered }, ...(provider === null ? { provider: null } : {}) };
    return !provider || patch.primary ? next : { ...next, primary: { provider } };
  });

export type ImageGenCredentialPatch = Pick<ImageGenerationConfig, "key" | "customApiKey" | "geminiKey">;

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const keyed = z.object({ key: z.string().optional() }).catch({});
const imageKeysOnly = z.object({ key: z.string().optional(), geminiKey: z.string().optional(), customApiKey: z.string().optional() }).catch({});

/** Every key `imageProviderKey` reads (importing it here would loop back through config.ts). */
function storedImageKeys(disk: Record<string, unknown>): string[] {
  const image = imageKeysOnly.parse(disk.imageGen ?? {});
  const connections = ["xai", "openrouter", "openai", "modelgo"].map((section) => keyed.parse(disk[section] ?? {}).key);
  const speech = z.object({ geminiKey: z.string().optional() }).catch({}).parse(disk.tts ?? {}).geminiKey;
  return [image.key, image.geminiKey, image.customApiKey, speech, ...connections]
    .map((key) => key?.trim() ?? "").filter(Boolean);
}

/** `saveConfig` around a save: a model equal to a key, before or after it, is refused when typed and dropped when stored, since
 * reads hide such a model only while that key stays configured. */
export function keepKeysOutOfImageModels(disk: Record<string, unknown>, patch: z.output<typeof imageGenPatchSchema> | undefined): () => void {
  const before = storedImageKeys(disk);
  return () => {
    const keys = new Set([...before, ...storedImageKeys(disk)]);
    const isKey = (model: unknown) => typeof model === "string" && keys.has(model.trim());
    if ([patch?.primary?.model, patch?.fallback?.model, patch && "customModel" in patch ? patch.customModel : undefined].some(isKey)) {
      throw Object.assign(new Error("This is an API key, not a model ID: paste the key in the key field instead"), { status: 400 });
    }
    if (!isRecord(disk.imageGen)) return;
    const next = { ...disk.imageGen };
    for (const name of ["primary", "fallback"]) {
      const slot = next[name];
      if (isRecord(slot) && isKey(slot.model)) {
        const { model: _dropped, ...kept } = slot;
        next[name] = kept;
      }
    }
    if (isKey(next.customModel)) delete next.customModel;
    disk.imageGen = next;
  };
}

/** `saveConfig` after merging a patch: moves a ChatGPT sign-in slot to `imageGen.chatgpt`, and forgets that key when the
 * patch puts another provider in its slot. */
export function storeChatgptChoiceApart(disk: Record<string, unknown>, patch: z.output<typeof imageGenPatchSchema> | undefined): void {
  if (!isRecord(disk.imageGen)) return;
  const next = { ...disk.imageGen };
  for (const slot of ["primary", "fallback"] as const) {
    const chosen = next[slot];
    if (isRecord(chosen) && chosen.provider === "chatgpt") {
      delete next[slot];
      next.chatgpt = { slot, ...typeof chosen.model === "string" && chosen.model ? { model: chosen.model } : {} };
    } else if (patch && slot in patch && isRecord(next.chatgpt) && next.chatgpt.slot === slot) {
      delete next.chatgpt;
    }
  }
  disk.imageGen = next;
}

/** The saved image settings with the keys the environment sets laid over them. */
export function imageGenWithEnv(saved: ImageGenerationConfig | undefined, env: NodeJS.ProcessEnv = process.env): ImageGenerationConfig {
  const cfg: ImageGenerationConfig = { ...saved };
  if (env.OMB_OPENAI_IMAGE_KEY !== undefined) cfg.key = env.OMB_OPENAI_IMAGE_KEY;
  if (env.OMB_CUSTOM_IMAGE_KEY !== undefined) cfg.customApiKey = env.OMB_CUSTOM_IMAGE_KEY;
  if (env.OMB_GEMINI_IMAGE_KEY !== undefined) cfg.geminiKey = env.OMB_GEMINI_IMAGE_KEY;
  return cfg;
}
