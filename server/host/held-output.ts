// What a bot writes while its words are kept from clients (a goal lead's turn, a Chief's review). Clients still learn that
// the turn is alive, and nothing else.
import { newId, type RuntimeEvent } from "../contracts.ts";

export const HELD_OUTPUT_SIGNAL_MS = 15_000;

/** A turn's reply as it is written: its words and pictures, and what its subagents say. */
export function isReplyOutput(event: RuntimeEvent): boolean {
  if (event.type === "content.delta") return event.streamKind === "assistant_text";
  if (event.type === "item.completed") return event.itemType === "assistant_text" || event.itemType === "assistant_image";
  return event.type.startsWith("subagent.");
}

/** Sends one live frame for held output that arrives, at most one per thread in HELD_OUTPUT_SIGNAL_MS, so a turn that
 * stops writing goes quiet. It is the frame thinking engines already send, so every released client accepts it. */
export function createHeldOutput(send: (event: RuntimeEvent) => void, now: () => number = Date.now) {
  const sentAt = new Map<string, number>();
  return {
    /** Security: the frame is built from these fields only, since `raw` and every other field may carry the held words. */
    arrived({ provider, providerInstanceId, threadId, turnId, createdAt }: RuntimeEvent): void {
      const at = now(), last = sentAt.get(threadId);
      if (last !== undefined && at - last < HELD_OUTPUT_SIGNAL_MS) return;
      sentAt.set(threadId, at);
      send({ eventId: newId(), provider, providerInstanceId, threadId, turnId, createdAt, type: "item.updated", itemType: "reasoning" });
    },
    turnEnded(threadId: string): void {
      sentAt.delete(threadId);
    },
  };
}
