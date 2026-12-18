import type { Store } from "../store.ts";
import type { ChannelRuntime } from "./runtime.ts";
import type { ChannelStore } from "./store.ts";

export interface ChannelReplyRelayDeps {
  store: Pick<Store, "botByThread" | "onChange">;
  channels: Pick<ChannelStore, "conversationForThread">;
  runtime: Pick<ChannelRuntime, "reply">;
  limit?: number;
}

/**
 * Sends each bot's terminal reply back to the external conversation linked to its thread. A terminal marker is patched
 * once per turn; the sent-id set absorbs the status patches that follow it.
 */
export function relayChannelReplies(deps: ChannelReplyRelayDeps): () => void {
  const sent = new Set<string>();
  const limit = deps.limit ?? 500;
  let active = true;

  const deliver = (threadId: string, message: { id: string; role: string; kind: string; text?: string; turnTerminal?: boolean }) => {
    if (!active || message.role !== "bot" || message.kind !== "text" || message.turnTerminal !== true) return;
    const text = message.text?.trim();
    if (!text || sent.has(message.id)) return;
    const bot = deps.store.botByThread(threadId);
    if (!bot) return;
    const linked = deps.channels.conversationForThread(bot.id, threadId);
    if (!linked) return;
    sent.add(message.id);
    while (sent.size > limit) sent.delete(sent.values().next().value!);
    const replyToMessageId = linked.conversation.lastInboundMessageId;
    void deps.runtime.reply(bot.id, threadId, text, replyToMessageId ? { replyToMessageId } : {}).catch((error: unknown) => {
      console.warn(`[channels] could not deliver ${linked.platform} reply for ${bot.id}: ${error instanceof Error ? error.message : String(error)}`);
    });
  };

  const unsubscribe = deps.store.onChange((change) => {
    if (change.type === "message" || change.type === "message.patch") deliver(change.threadId, change.message);
  });
  return () => {
    active = false;
    unsubscribe();
  };
}
