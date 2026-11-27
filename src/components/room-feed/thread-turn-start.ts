import { useRef } from "react";
import type { Group, GroupTask } from "@/state/store";

type Room = Pick<Group, "threadId" | "busyBotId" | "turnStartedAt">;
type Thread = Pick<GroupTask, "threadId" | "working" | "busyBotId">;

/** The server timestamps the speaker on the shared thread only. Other topics use the first time this viewer saw that speaker working. */
export function threadTurnStart(room: Room, thread: Thread, seen: Map<string, number>, now = Date.now()): number | null {
  const speaker = thread.busyBotId ?? null;
  const key = `${thread.threadId}:${speaker ?? ""}`;
  if (!thread.working && !speaker) {
    for (const old of seen.keys()) if (old.startsWith(`${thread.threadId}:`)) seen.delete(old);
    return null;
  }
  if (thread.threadId === room.threadId && typeof room.turnStartedAt === "number" && (!speaker || room.busyBotId === speaker)) return room.turnStartedAt;
  if (!seen.has(key)) seen.set(key, now);
  return seen.get(key)!;
}

export function useThreadTurnStart(room: Room | undefined, thread: Thread | undefined): number | null {
  const seen = useRef(new Map<string, number>()).current;
  return room && thread ? threadTurnStart(room, thread, seen) : null;
}
