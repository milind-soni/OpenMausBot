import type { Message } from "@/state/store";
import { isStoppedTurnName } from "../../shared/client-cancel";

const spoken = (message: Message): message is Message & { text: string } =>
  message.role === "bot" && message.kind === "text" && Boolean(message.text?.trim());

/** Fallback speech for a take-turns call that speaks only final replies: hold bot text until the turn ends, then say
 * its last reply once. Tool rows and stopped turns stay silent. */
export function planFinalOnlySpeech(
  fresh: readonly Message[],
  busy: boolean,
  stoppedTurns: Set<string>,
): { seen: string[]; speak?: string } {
  let stopsUntagged = false;
  for (const message of fresh) {
    if (message.kind !== "activity" || !message.tool || !isStoppedTurnName(message.tool.name)) continue;
    if (message.turnId) {
      stoppedTurns.add(message.turnId);
      continue;
    }
    stopsUntagged = true;
    for (const reply of fresh) if (spoken(reply) && reply.turnId) stoppedTurns.add(reply.turnId);
  }
  const isStopped = (message: Message): boolean =>
    message.turnId !== undefined ? stoppedTurns.has(message.turnId) : stopsUntagged;
  const isPending = (message: Message): boolean =>
    spoken(message) && message.turnTerminal !== true && !isStopped(message) && (message.turnId !== undefined || busy);
  const live = (message: Message): message is Message & { text: string } =>
    spoken(message) && !isStopped(message);
  const final = fresh.filter(live).filter((message) => !isPending(message)).at(-1);
  const finalIndex = final ? fresh.indexOf(final) : -1;
  const seen = fresh.filter((message, index) => !isPending(message) || index < finalIndex).map((message) => message.id);
  return final ? { seen, speak: final.text } : { seen };
}
