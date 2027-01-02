import { savedReplyText } from "../harness/public-reply.ts";
import type { Message } from "../store.ts";
import type { TelegramChat } from "../telegram.ts";
import { teamSlackLines, teamSlackPhase } from "./team-slack-host.ts";

type Live = Parameters<typeof teamSlackPhase>[2] & { preview: boolean };

function publicText(line: Message, botId: string): string | undefined {
  if (line.role !== "bot" || line.kind !== "text" || line.from || line.roomRequest || line.threadRef || line.threadPost || line.peerPost || line.webhookPost
      || line.tool || line.card || line.emailDraft || line.draftBlock) return;
  if (line.text?.trim() && !/<\s*attached-(?:file|image)\b/i.test(line.text)) return savedReplyText(line.text, botId).trim() || undefined;
}

/** Only the parent conversation's durable assistant text, never a child thread or a runtime/tool delta. */
export function telegramReply(
  botId: string, path: readonly Message[], id: string, live: Live,
  pending: Parameters<TelegramChat["result"]>[3],
): ReturnType<TelegramChat["result"]> {
  const phase = teamSlackPhase(path, id, live);
  if (phase === "unsettled") return { state: "unsettled" };
  const lines = teamSlackLines(path, id);
  const request = lines && path[lines.request];
  const owns = !!request && lines?.at === lines?.request;
  const after = owns ? path.slice(lines!.request + 1) : [];
  const next = after.findIndex(line => line.role === "user" && !line.steered);
  const attached = after.filter(line => line.requestMessageId === request?.id);
  if (phase.state === "running") {
    const delegated = owns && !live.queued && (next < 0 ? live.handedOn : Boolean(live.requestHandedOn));
    const preview = live.preview && owns && !live.queued && next < 0 && !delegated
      ? attached.findLast(line => line.itemId && !line.turnTerminal && !line.attachments?.length && publicText(line, botId))
      : undefined;
    return { state: "working", preview: preview && publicText(preview, botId), delegated };
  }
  if (phase.state === "waiting") return { state: "waiting" };
  if (phase.state !== "completed") return { state: "ended" };
  if (lines && lines.request > lines.at && pending.some(item => item.id === request?.sendId)) return { state: "joined" };
  const terminal = attached.findLast(line => line.turnTerminal && publicText(line, botId))
    ?? (next < 0 ? after : after.slice(0, next)).findLast(line => !line.requestMessageId && line.turnTerminal && publicText(line, botId));
  return { state: "ended", text: terminal && publicText(terminal, botId) };
}
