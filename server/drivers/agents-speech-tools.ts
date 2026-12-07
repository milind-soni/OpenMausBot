import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

export const SPEECH_TEXT_MAX_CHARS = 5000;
export const SPEECH_TOOL_NAMES: ReadonlySet<string> = new Set(["generate_speech"]);

export async function callSpeechTool(args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const { ok, body } = await context.client.apiResponse("/api/internal/speech/generate", {
    method: "POST",
    body: JSON.stringify({ fromBotId: context.botId, fromThreadId: context.threadId, ...args }),
  });
  return ok ? { text: String(body.text ?? "") } : { text: String(body.error ?? "Nothing was spoken. Try again shortly."), isError: true };
}

export const SPEECH_TOOL_DEFINITIONS = [
  {
    name: "generate_speech",
    description: "Speak text in your voice into a working audio file, not attached. Answers its path and length in seconds.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        text: { type: "string", minLength: 1, maxLength: SPEECH_TEXT_MAX_CHARS, description: "The words, as they should be said." },
        save_as: { type: "string", minLength: 1, maxLength: 1000, description: "New .mp3 or .wav path in your working folder; the file keeps the audio's real type. audio/speech-<date>-<time> when omitted." },
      },
      required: ["text"],
    },
  },
];
