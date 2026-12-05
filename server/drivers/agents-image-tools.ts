import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

export const IMAGE_PROMPT_MAX_CHARS = 4000;
export const IMAGE_MAX_REFERENCES = 4;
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
      "Change an image from an instruction, optionally guided by a markup PNG. The person sees the result in the chat once made. Needs GPT-Image-2.6 on OpenAI.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        prompt: { type: "string", minLength: 1, maxLength: IMAGE_PROMPT_MAX_CHARS, description: "What to change, in English. Refer to the marks if there is a markup." },
        image: { type: "string", minLength: 1, maxLength: 1000, description: "Path of the PNG, JPEG or WebP to change: in your working folder, or attached in this chat." },
        markup: { type: "string", minLength: 1, maxLength: 1000, description: "Path of a transparent PNG at the image's exact size, with marks (circles, arrows, scribbles) where to change." },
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
        aspect: { type: "string", enum: ["1:1", "16:9", "9:16"], description: "Shape; square when omitted." },
        format: { type: "string", enum: ["gif"], description: "gif makes an animated GIF; only GPT-Image-2.6 models on OpenAI can." },
        frames: { type: "integer", minimum: 2, maximum: 16, description: "GIF frame count; 9 when omitted." },
        frameDurationMs: { type: "integer", minimum: 20, maximum: 2000, description: "GIF milliseconds per frame; 200 when omitted." },
        provider: { type: "string", enum: ["openai", "xai", "gemini", "openrouter", "higgsfield", "custom"], description: "Only when the person named one; it must be their base or backup." },
        references: { type: "array", items: { type: "string", minLength: 1, maxLength: 1000 }, minItems: 1, maxItems: IMAGE_MAX_REFERENCES, description: `Paths of up to ${IMAGE_MAX_REFERENCES} PNG, JPEG or WebP images to work from (a logo, a product, a character): in your working folder, or attached in this chat.` },
        save_as: SAVE_AS,
      },
      required: ["prompt"],
    },
  },
];

/** The image tools while `features.chatgptSignIn` is on: edits work there too, and a person may name it. */
export function withChatGptImages<T extends { name: string; description: string; inputSchema: { properties: Record<string, unknown> } }>(tool: T): T {
  if (tool.name === "edit_image") return { ...tool, description: tool.description.replace("Needs GPT-Image-2.6 on OpenAI.", "Needs GPT-Image-2.6 on OpenAI or ChatGPT sign-in.") };
  if (tool.name !== "generate_image") return tool;
  const provider = tool.inputSchema.properties.provider as { enum: string[] };
  const enumWith = [...provider.enum.slice(0, -1), "chatgpt", ...provider.enum.slice(-1)];
  return { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, provider: { ...provider, enum: enumWith } } } };
}
