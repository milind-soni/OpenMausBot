import type { WireMessage } from "../shared/wire.ts";
import { requestNeedsInput } from "./guarded-requests.ts";

export type ThreadWaitState = "working" | "waiting" | "succeeded" | "failed" | "cancelled" | "interrupted" | "missing";
export interface ThreadWaitTarget { kind: "thread_settled"; botId: string; threadId: string; messageId: string; outcome: "settled" | "succeeded" }

export function threadWaitState(messages: readonly WireMessage[], messageId: string, currentMessageId: string | undefined, busy: boolean): ThreadWaitState {
  const request = messages.find(message => message.id === messageId && message.role === "user" && !message.peerAsk && !message.steered);
  if (!request) return "missing";
  if (request.requestCancelled) return "cancelled";
  const replies = messages.filter(message => message.requestMessageId === messageId);
  if (replies.some(requestNeedsInput)) return "waiting";
  if (currentMessageId === messageId && busy) return "working";
  const terminal = replies.findLast(message => message.turnTerminal && message.role === "bot" && message.kind === "text");
  if (request.requestPending === false && terminal?.turnSucceeded === true) return "succeeded";
  if (replies.findLast(message => message.turnSucceeded !== undefined)?.turnSucceeded === false) return "failed";
  return "interrupted";
}
