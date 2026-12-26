// A send shows at once as an optimistic user message; the server's copy, which carries the same sendId, replaces it.
import { ApiError } from "./api";
import type { Message } from "./store";

export const optimisticMessageId = (sendId: string): string => `optimistic-${sendId}`;

export function optimisticUserMessage(
  text: string,
  sendId: string,
  replyToId?: string,
  parentId?: string | null,
  channelMode?: "chat" | "goal",
): Message {
  return {
    id: optimisticMessageId(sendId),
    role: "user",
    kind: "text",
    text,
    at: Date.now(),
    parentId: parentId ?? null,
    replyToId,
    sendId,
    channelMode,
  };
}

/** The leaf the server holds once an optimistic send is rolled back: from the send's parent, follow the first real
 * child that arrived after it, down to the end. Children can arrive before their parents (a late parent insertion
 * re-parents its former children in place), so this walks the parent links rather than the array order. */
export function leafAfterOptimisticRollback(messages: readonly Message[], optimistic: Message): string | null {
  const later = messages.slice(messages.indexOf(optimistic) + 1)
    .filter((message) => !(message.sendId && message.id === optimisticMessageId(message.sendId)));
  let leafId = optimistic.parentId ?? null;
  const seen = new Set<string | null>([leafId]);
  for (;;) {
    const child = later.find((message) => (message.parentId ?? null) === leafId);
    if (!child || seen.has(child.id)) return leafId;
    seen.add(child.id);
    leafId = child.id;
  }
}

/** Whether the server's copy of a send is in these messages. */
export function sendArrived(messages: readonly Message[] | undefined, sendId: string): boolean {
  return Boolean(messages?.some((message) => message.sendId === sendId && message.id !== optimisticMessageId(sendId)));
}

/** Retries span a network switch or a brief loss of connectivity (Wi-Fi ↔ cellular, a locked phone) — roughly
 * [1s, 3s, 10s, 30s, 60s, 120s], so a send that failed mid-transition is asked again once the network is back
 * instead of silently dying after ~4 s. */
export const LOST_SEND_RETRY_MS = [1_000, 3_000, 10_000, 30_000, 60_000, 120_000] as const;

/** A send whose answer was lost may still have reached the server. It is asked again with the same sendId, which the
 * server never delivers twice, until it answers, refuses, its copy arrives on the live stream, or the retries above
 * run out. */
export async function sendReconciled<T>(
  post: () => Promise<T>,
  arrived: () => boolean,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<{ body: T } | { arrived: true }> {
  for (let attempt = 0; ; attempt++) {
    try {
      return { body: await post() };
    } catch (error) {
      const lost = !(error instanceof ApiError) && (error as { name?: unknown } | null)?.name !== "AbortError";
      if (!lost) {
        if (attempt > 0 && arrived()) return { arrived: true };
        throw error;
      }
      if (arrived()) return { arrived: true };
      const delay = LOST_SEND_RETRY_MS[attempt];
      if (delay === undefined) throw error;
      await wait(delay);
      if (arrived()) return { arrived: true };
    }
  }
}
