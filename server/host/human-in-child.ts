import type { Message } from "../store.ts";

export type ChildThreadMessage = Pick<
  Message,
  "role" | "kind" | "at" | "peerAsk" | "automated" | "aside" | "relayed" | "via" | "fromApp" | "reaction" | "answersRequest"
>;

/** True when a person sent a direct message in the child conversation (excluding bot/peer asks, automations,
 * relays, API calls, app events, asides, and emoji reactions). */
export function isDirectPersonMessage(message: ChildThreadMessage): boolean {
  return message.role === "user"
    && (message.kind === undefined || message.kind === "text")
    && !message.peerAsk
    && !message.automated
    && !message.aside
    && !message.relayed
    && message.via !== "api"
    && !message.fromApp
    && !message.answersRequest
    && !message.reaction;
}

/** True when a person spoke directly in the child thread at or after the handoff started (`since`). */
export function hasHumanInterventionInChild(
  messages: readonly ChildThreadMessage[],
  since: number,
): boolean {
  return messages.some((message) => message.at >= since && isDirectPersonMessage(message));
}
