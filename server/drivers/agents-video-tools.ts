import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

export const VIDEO_PROMPT_MAX_CHARS = 4000;
export const VIDEO_REFERENCES_MAX = 4;
export const VIDEO_TOOL_NAMES: ReadonlySet<string> = new Set(["generate_video"]);

export async function callVideoTool(args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const { ok, body } = await context.client.apiResponse("/api/internal/videos/generate", {
    method: "POST",
    body: JSON.stringify({ fromBotId: context.botId, fromThreadId: context.threadId, ...args }),
  });
  return ok ? { text: String(body.text ?? "") } : { text: String(body.error ?? "The clip was not made. Do not try again without asking the person: a paid job may have started."), isError: true };
}

const FILE_PATH = { type: "string", minLength: 1, maxLength: 1000 } as const;

export const VIDEO_TOOL_DEFINITIONS = [
  {
    name: "generate_video",
    description:
      "Make one short video clip from a text description, on the person's own video key: each clip costs real money and takes one to several minutes. The clip is saved in your working folder and the person sees it in the chat when it is made; with save_as it is a working file, shown only as a small mark. Pass quote true first to learn the price without making anything. Never call it again for a clip that failed or timed out without asking the person, since it may already be paid for.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        prompt: { type: "string", minLength: 1, maxLength: VIDEO_PROMPT_MAX_CHARS, description: "What happens in the clip, in English: subject, action, camera, setting, light, and any speech or sound." },
        seconds: { type: "integer", minimum: 1, maximum: 30, description: "Length; the model's nearest supported length at or above it is used." },
        aspect: { type: "string", enum: ["9:16", "16:9", "1:1"], description: "Shape; 16:9 when omitted." },
        resolution: { type: "string", enum: ["480p", "720p", "1080p"], description: "720p when omitted; the model's nearest when it lacks it." },
        audio: { type: "boolean", description: "Whether the clip has sound; the model's default when omitted." },
        first_frame: { ...FILE_PATH, description: "Path of a PNG, JPEG or WebP in your working folder the clip starts from." },
        last_frame: { ...FILE_PATH, description: "Path of an image the clip ends on." },
        references: { type: "array", maxItems: VIDEO_REFERENCES_MAX, items: FILE_PATH, description: "Image paths that fix the look or a character across clips." },
        save_as: { ...FILE_PATH, description: "Where to save, a new .mp4 path in your working folder; videos/clip-<date>-<time>.mp4 when omitted." },
        model: { type: "string", minLength: 1, maxLength: 200, description: "Only when the person named a model." },
        quote: { type: "boolean", description: "true answers the price and the settings it would use; nothing is made or spent." },
      },
      required: ["prompt"],
    },
  },
];
