import type { Message } from "@/state/store";

/** The replies another model than the one before gave, by the row their turn starts at. */
export function modelSwitchesByStart(messages: readonly Message[]): ReadonlyMap<string, Message> {
  const starts = new Map<string, Message>();
  for (const reply of messages) {
    if (!reply.modelSwitch) continue;
    let start = messages.findIndex((row) => row === reply || (row.turnId !== undefined && row.turnId === reply.turnId));
    while (messages[start - 1]?.role === "user") start -= 1;
    starts.set(messages[start]!.id, reply);
  }
  return starts;
}
