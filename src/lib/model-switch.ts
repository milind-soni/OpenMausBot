import type { Message } from "@/state/store";

/** The replies another model than the one before gave, by the first row of their turn the chat shows. */
export function modelSwitchesByStart(messages: readonly Message[]): ReadonlyMap<string, Message> {
  const starts = new Map<string, Message>();
  for (const reply of messages) {
    if (!reply.modelSwitch) continue;
    let start = messages.findIndex((row) => row === reply || (row.turnId !== undefined && row.turnId === reply.turnId));
    for (let i = start - 1; messages[i]?.role === "user"; i -= 1) if (!messages[i]!.reaction) start = i;
    starts.set(messages[start]!.id, reply);
  }
  return starts;
}
