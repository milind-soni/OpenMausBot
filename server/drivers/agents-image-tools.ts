import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

/** Characters a prompt may take. Muse Image 2 has a 66K-token context on OpenRouter, and the gateways that front it
 * document caps from 4,000 to 200,000 characters. 120,000 is about 30,000 tokens - half of Muse's context - for
 * this deployment; a stricter provider refuses what it cannot take. */
export const IMAGE_PROMPT_MAX_CHARS = 120_000;
export const IMAGE_MAX_REFERENCES = 10;
export const IMAGE_TOOL_NAMES: ReadonlySet<string> = new Set(["generate_image", "edit_image"]);

export async function callImageTool(name: string, args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const { ok, body } = await context.client.apiResponse(name === "edit_image" ? "/api/internal/images/edit" : "/api/internal/images/generate", {
    method: "POST",
    body: JSON.stringify({ fromBotId: context.botId, fromThreadId: context.threadId, ...args }),
  });
  return ok ? { text: String(body.text ?? "") } : { text: String(body.error ?? "The image was not generated. Try again shortly."), isError: true };
}

const SAVE_AS = { type: "string", minLength: 1, maxLength: 1000, description: "A new path in your working folder (.png, .jpg, .webp): saved there with its real type as a working file, shown small in the chat." } as const;

export const IMAGE_TOOL_DEFINITIONS = [
  {
    name: "edit_image",
    description:
      "Change an image from an instruction. Works on any connected reference-capable model; a transparent markup PNG requires GPT-Image-2.6 on OpenAI. The person sees the result in the chat once made.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        prompt: { type: "string", minLength: 1, maxLength: IMAGE_PROMPT_MAX_CHARS, description: "What to change, in English. Refer to the marks if there is a markup." },
        image: { type: "string", minLength: 1, maxLength: 1000, description: "Path of the PNG, JPEG or WebP to change: in your working folder, or attached in this chat." },
        markup: { type: "string", minLength: 1, maxLength: 1000, description: "Path of a transparent PNG at the image's exact size, with marks where to change (GPT-Image-2.6 on OpenAI only)." },
        aspect: { type: "string", maxLength: 10, description: "Shape such as 1:1, 16:9 or 3:4 when supported by the model." },
        resolution: { type: "string", maxLength: 10, description: "Size tier such as 1K, 2K or 4K when supported by the model." },
        output_format: { type: "string", enum: ["png", "jpeg", "webp"], description: "File type when supported by the model." },
        provider: { type: "string", enum: ["openai", "xai", "gemini", "openrouter", "modelgo", "higgsfield", "custom"], description: "Only when the person named one." },
        params: { type: "object", additionalProperties: true, description: "Optional provider-specific parameters passed through as supported by the selected model." },
        save_as: SAVE_AS,
      },
      required: ["prompt", "image"],
    },
  },
  {
    name: "generate_image",
    description:
      "Create one image from a description and optional reference images. The person sees it in the chat once made; do not attach, describe or link it again. Prompt in English, concrete and visual.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        prompt: { type: "string", minLength: 1, maxLength: IMAGE_PROMPT_MAX_CHARS, description: "What the image shows: subject, setting, style, lighting." },
        aspect: { type: "string", maxLength: 10, description: "Shape such as 1:1, 16:9, 3:4 or 21:9; the selected model takes its own list and refuses others with what it takes. Square when omitted." },
        resolution: { type: "string", maxLength: 10, description: "Size tier such as 1K, 2K or 4K, for a model that offers tiers; leave it out otherwise." },
        output_format: { type: "string", enum: ["png", "jpeg", "webp"], description: "File type, for a model that takes a choice; the model's default when omitted." },
        format: { type: "string", enum: ["gif"], description: "gif makes an animated GIF; only GPT-Image-2.6 models on OpenAI can." },
        frames: { type: "integer", minimum: 2, maximum: 16, description: "GIF frame count; 9 when omitted." },
        frameDurationMs: { type: "integer", minimum: 20, maximum: 2000, description: "GIF milliseconds per frame; 200 when omitted." },
        provider: { type: "string", enum: ["openai", "xai", "gemini", "openrouter", "modelgo", "higgsfield", "custom"], description: "Only when the person named one; it must be their base or backup." },
        references: { type: "array", items: { type: "string", minLength: 1, maxLength: 1000 }, minItems: 1, maxItems: IMAGE_MAX_REFERENCES, description: `Paths of up to ${IMAGE_MAX_REFERENCES} PNG, JPEG or WebP images to work from (a logo, a product, a character): in your working folder, or attached in this chat.` },
        params: { type: "object", additionalProperties: true, description: "Optional provider-specific parameters passed through as supported by the selected model." },
        save_as: SAVE_AS,
      },
      required: ["prompt"],
    },
  },
];
