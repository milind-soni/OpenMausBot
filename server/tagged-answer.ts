// "@Chief how much did we spend today?" in Wes's one-to-one chat: Wes asks Chief (coordinate_bots consult), and Chief's
// answer shows in that chat as Chief's own reply, under Chief's name, instead of a folded teammate row Wes must repeat.
import type { HandoffView } from "./coordinator.ts";
import type { WireBot } from "../shared/wire.ts";
import type { Message } from "./store.ts";
import { redactSecretsInText } from "./redact.ts";

/** The reply row a teammate's finished consult leaves in the person's chat when the person tagged that teammate there,
 * or null when it is any other hand-off: rooms, work, notices, nested asks, failures and untagged teammates keep their
 * teammate row. */
export function taggedAnswerRow(
  child: Pick<HandoffView, "id" | "botId" | "mode" | "status" | "result">,
  parent: Pick<HandoffView, "botId" | "groupId" | "parentId">,
  bot: Pick<WireBot, "id" | "name" | "color"> | null | undefined,
  tagged: (botId: string) => boolean,
  requestMessageId?: string,
): Omit<Message, "id" | "at"> | null {
  if (!bot || parent.groupId || parent.parentId || child.botId === parent.botId || child.mode !== "consult" || child.status !== "completed") return null;
  const text = tagged(child.botId) ? redactSecretsInText(child.result.trim()) : "";
  return text ? { role: "bot", kind: "text", text, from: { botId: bot.id, name: bot.name, color: bot.color }, roomRequest: { id: child.id, phase: "result" },
    ...(requestMessageId ? { requestMessageId } : {}) } : null;
}

/** The teammate a person's request line replies to, in a one-to-one chat: replying to its message tags it. */
export function repliedTeammate(thread: readonly Pick<Message, "id" | "role" | "replyToId" | "from">[], requestMessageId: string | undefined, botId: string): string | undefined {
  const line = requestMessageId ? thread.find((one) => one.id === requestMessageId) : undefined;
  const target = line?.role === "user" && line.replyToId ? thread.find((one) => one.id === line.replyToId) : undefined;
  return target?.role === "bot" && target.from && target.from.botId !== botId ? target.from.botId : undefined;
}

/** The Mentions section naming the teammates a person tagged. `oneToOne`: the person's own one-to-one chat, at the top of
 * the conversation. `direct`: the person let those teammates answer there themselves (`tagAnswers` on the send). */
export function taggedSection(named: string, oneToOne: boolean, direct: boolean): string {
  if (oneToOne && direct) {
    return `The user is asking these existing teammates directly: ${named}. Ask each one with coordinate_bots in consult mode, passing the user's message and only the few lines of this chat it depends on, never the whole chat; do not substitute native helper agents for these bots. Do not answer the question yourself: each answer shows in this chat under that teammate's own name. Afterwards add nothing, unless a teammate left out something the user asked for.`;
  }
  return `The user named these existing teammates: ${named}. Use coordinate_bots when their contribution is needed; do not substitute native helper agents for these bots.${oneToOne ? " When you ask a tagged teammate a question with consult, its answer shows in this chat under its own name: do not repeat it; add only what it left out, or nothing." : ""}`;
}
