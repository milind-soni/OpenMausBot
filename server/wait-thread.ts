import type { WireMessage } from "../shared/wire.ts";
import { requestNeedsInput } from "./guarded-requests.ts";

export type ThreadWaitState = "working" | "waiting" | "succeeded" | "failed" | "cancelled" | "interrupted" | "missing";
export interface PinnedRequest { botId: string; threadId: string; messageId: string }
export interface ThreadWaitTarget extends PinnedRequest {
  kind: "thread_settled";
  outcome: "settled" | "succeeded";
  others?: PinnedRequest[];
  match?: "any" | "all";
}

export function threadVerdict(condition: ThreadWaitTarget, read: (target: ThreadWaitTarget) => ThreadWaitState) {
  const statuses = [condition, ...(condition.others ?? [])].map(target => ({
    id: target.messageId, state: read({ ...condition, ...target }),
  }));
  const invalid = statuses.find(({ state }) => state === "missing" || state === "interrupted");
  const detail = statuses.map(item => "Request " + item.id + ": " + item.state + ".").join(" ");
  if (invalid) return { met: false, stopped: detail };
  const pending = statuses.filter(item => item.state === "working" || item.state === "waiting").length;
  const met = condition.outcome === "settled" ? statuses.length - pending : statuses.filter(item => item.state === "succeeded").length;
  const required = condition.match === "any" ? 1 : statuses.length;
  if (met >= required) return { met: true, detail };
  return met + pending < required ? { met: false, stopped: detail } : { met: false };
}

export function threadWaitState(messages: readonly WireMessage[], messageId: string, currentMessageId: string | undefined, busy: boolean): ThreadWaitState {
  let request: WireMessage | undefined, terminal: WireMessage | undefined, outcome: boolean | undefined;
  let waiting = false;
  for (const message of messages) {
    if (message.id === messageId && message.role === "user" && !message.peopleOnly && !message.peerAsk && !message.steered) request = message;
    if (message.requestMessageId !== messageId) continue;
    waiting ||= requestNeedsInput(message);
    if (message.turnTerminal && message.role === "bot" && message.kind === "text") terminal = message;
    if (message.turnSucceeded !== undefined) outcome = message.turnSucceeded;
  }
  if (!request) return "missing";
  if (request.requestCancelled) return "cancelled";
  if (waiting) return "waiting";
  if (currentMessageId === messageId && busy) return "working";
  if (request.requestPending === false && terminal?.turnSucceeded === true) return "succeeded";
  if (outcome === false) return "failed";
  return "interrupted";
}
