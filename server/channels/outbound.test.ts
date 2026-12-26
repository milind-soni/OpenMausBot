import { describe, expect, it, vi } from "vitest";

import type { Store } from "../store.ts";
import { relayChannelReplies } from "./outbound.ts";

type Listener = Parameters<Store["onChange"]>[0];

function fixture(linked = true) {
  const listeners = new Set<Listener>();
  const reply = vi.fn(async () => ({ ok: true as const, messageIds: ["sent-1"], parts: 1, accepted: 1 }));
  const store = {
    botByThread: (threadId: string) => threadId === "thread-1" ? { id: "bot-1" } : undefined,
    onChange: (listener: Listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as Parameters<typeof relayChannelReplies>[0]["store"];
  const channels = {
    conversationForThread: (botId: string, threadId: string) => linked && botId === "bot-1" && threadId === "thread-1"
      ? { platform: "discord" as const, key: "chat-1", conversation: { conversationId: "chat-1", threadId, lastInboundMessageId: "42" } }
      : null,
  } as unknown as Parameters<typeof relayChannelReplies>[0]["channels"];
  const stop = relayChannelReplies({ store, channels, runtime: { reply: reply as never } });
  const emit = (change: Parameters<Listener>[0]) => { for (const listener of listeners) listener(change); };
  return { listeners, reply, stop, emit };
}

describe("channel reply relay", () => {
  it("relays one terminal assistant message to the linked external conversation and absorbs later patches", () => {
    const f = fixture();
    const message = { id: "m-1", role: "bot", kind: "text", text: "Done.", turnTerminal: true, at: 1 };
    f.emit({ type: "message.patch", threadId: "thread-1", message } as never);
    f.emit({ type: "message.patch", threadId: "thread-1", message: { ...message, turnSucceeded: true } } as never);
    expect(f.reply).toHaveBeenCalledOnce();
    expect(f.reply).toHaveBeenCalledWith("bot-1", "thread-1", "Done.", { replyToMessageId: "42" });
  });

  it("ignores non-terminal messages, unlinked threads and messages emitted after shutdown", () => {
    const f = fixture();
    f.emit({ type: "message", threadId: "thread-1", message: { id: "m-1", role: "bot", kind: "text", text: "Draft", at: 1 } as never });
    expect(f.reply).not.toHaveBeenCalled();
    f.emit({ type: "message", threadId: "thread-2", message: { id: "m-2", role: "bot", kind: "text", text: "Done", turnTerminal: true, at: 1 } as never });
    expect(f.reply).not.toHaveBeenCalled();
    f.stop();
    f.emit({ type: "message", threadId: "thread-1", message: { id: "m-3", role: "bot", kind: "text", text: "Done", turnTerminal: true, at: 1 } as never });
    expect(f.reply).not.toHaveBeenCalled();
    expect(f.listeners.size).toBe(0);
  });

  it("retries a reply Discord refused whole, and never resends one it partly accepted", async () => {
    const refused = fixture();
    refused.reply.mockResolvedValueOnce({ ok: false, error: { message: "rate limited", retryable: true, retryAfterMs: 0 }, messageIds: [], parts: 2, accepted: 0 } as never);
    refused.reply.mockResolvedValueOnce({ ok: true, messageIds: ["sent-2"], parts: 2, accepted: 2 } as never);
    const message = { id: "m-1", role: "bot", kind: "text", text: "Done.", turnTerminal: true, at: 1 };
    refused.emit({ type: "message.patch", threadId: "thread-1", message } as never);
    await vi.waitFor(() => expect(refused.reply).toHaveBeenCalledTimes(2));
    refused.emit({ type: "message.patch", threadId: "thread-1", message: { ...message, turnSucceeded: true } } as never);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(refused.reply).toHaveBeenCalledTimes(2);

    const partial = fixture();
    partial.reply.mockResolvedValueOnce({ ok: false, error: { message: "rate limited", retryable: true, retryAfterMs: 0 }, messageIds: ["sent-1"], parts: 2, accepted: 1 } as never);
    partial.emit({ type: "message.patch", threadId: "thread-1", message } as never);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(partial.reply).toHaveBeenCalledTimes(1);

    const acceptedWithoutId = fixture();
    acceptedWithoutId.reply.mockResolvedValueOnce({ ok: false, error: { message: "rate limited", retryable: true, retryAfterMs: 0 }, messageIds: [], parts: 2, accepted: 1 } as never);
    acceptedWithoutId.emit({ type: "message.patch", threadId: "thread-1", message } as never);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(acceptedWithoutId.reply).toHaveBeenCalledTimes(1);
  });

  it("does not relay when no external conversation is linked", () => {
    const f = fixture(false);
    f.emit({ type: "message.patch", threadId: "thread-1", message: { id: "m-1", role: "bot", kind: "text", text: "Done", turnTerminal: true } as never });
    expect(f.reply).not.toHaveBeenCalled();
  });
});
