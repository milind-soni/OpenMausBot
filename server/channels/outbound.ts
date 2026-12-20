import type { Store } from "../store.ts";
import type { ChannelRuntime } from "./runtime.ts";
import type { ChannelStore } from "./store.ts";

export interface ChannelReplyRelayDeps {
  store: Pick<Store, "botByThread" | "onChange">;
  channels: Pick<ChannelStore, "conversationForThread">;
  runtime: Pick<ChannelRuntime, "reply">;
  limit?: number;
}

const MAX_REPLY_ATTEMPTS = 3;

/**
 * Sends each bot's terminal reply back to the external conversation linked to its thread. A terminal marker is patched
 * once per turn; the sent-id set absorbs the status patches that follow it.
 */
export function relayChannelReplies(deps: ChannelReplyRelayDeps): () => void {
  const sent = new Set<string>();
  const inFlight = new Set<string>();
  const limit = deps.limit ?? 500;
  let active = true;

  const deliver = (threadId: string, message: { id: string; role: string; kind: string; text?: string; turnTerminal?: boolean }) => {
    if (!active || message.role !== "bot" || message.kind !== "text" || message.turnTerminal !== true) return;
    const text = message.text?.trim();
    if (!text || sent.has(message.id) || inFlight.has(message.id)) return;
    const bot = deps.store.botByThread(threadId);
    if (!bot) return;
    const linked = deps.channels.conversationForThread(bot.id, threadId);
    if (!linked) return;
    const replyToMessageId = linked.conversation.lastInboundMessageId;
    const warn = (why: string) => console.warn(`[channels] could not deliver ${linked.platform} reply for ${bot.id}: ${why}`);
    // Parts Discord already accepted are never sent again; only a reply it refused whole is retried.
    const send = async (attempt: number): Promise<void> => {
      const result = await deps.runtime.reply(bot.id, threadId, text, replyToMessageId ? { replyToMessageId } : {});
      if (result.ok) return;
      if (result.messageIds.length > 0 || !result.error.retryable || attempt >= MAX_REPLY_ATTEMPTS || !active) {
        warn(result.error.message);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, result.error.retryAfterMs ?? 1_000 * 2 ** attempt));
      if (active) await send(attempt + 1);
    };
    inFlight.add(message.id);
    void send(0).catch((error: unknown) => warn(error instanceof Error ? error.message : String(error))).finally(() => {
      inFlight.delete(message.id);
      sent.add(message.id);
      while (sent.size > limit) sent.delete(sent.values().next().value!);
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
