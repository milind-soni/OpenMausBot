import type { Json } from "./agents-client.ts";
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";

export const REACTION_TOOL = "react";

export async function callReactionTool(args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const messageId = String(args.message_id ?? "").trim();
  if (!messageId || typeof args.emoji !== "string" || typeof args.on !== "boolean") {
    return { text: "react needs message_id, emoji, and on (true to add, false to remove).", isError: true };
  }
  const result = await context.client.api("/api/internal/reactions", {
    method: "POST",
    body: JSON.stringify({
      fromBotId: context.botId, fromThreadId: context.threadId, messageId, emoji: args.emoji,
      on: args.on,
    }),
  });
  if (result.error) return { text: String(result.error), isError: true };
  const message = result.message && typeof result.message === "object" && !Array.isArray(result.message) ? result.message as Json : {};
  const reactions = Array.isArray(message.reactions) ? message.reactions : [];
  const own = reactions.find((reaction) => reaction && typeof reaction === "object" && !Array.isArray(reaction) && (reaction as Json).by === context.botId) as Json | undefined;
  const current = typeof own?.emoji === "string" ? ` Your ${own.emoji} reaction remains.` : "";
  const action = result.changed === true
    ? args.on ? "Reaction recorded." : "Reaction removed."
    : args.on ? "Reaction already recorded." : `Reaction unchanged: no reaction was removed.${current}`;
  return { text: `${action} It is quiet feedback, not an approval, and no turn was started.` };
}

export const REACTION_TOOL_DEFINITION = {
  name: REACTION_TOOL,
  description: "Add or remove your own quiet reaction to a message in the current room thread. Never answers an approval or question card and starts no turn.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      message_id: { type: "string", description: "A message in the current room thread." },
      emoji: { type: "string", description: "One of 👍 👎 ❤️ 😂 🎉 👀." },
      on: { type: "boolean", description: "True adds; false removes. Repeating the same value is safe." },
    },
    required: ["message_id", "emoji", "on"],
  },
};
