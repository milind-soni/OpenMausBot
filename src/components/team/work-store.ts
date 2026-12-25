import { useEffect, useSyncExternalStore } from "react";

import type { BoardItem } from "../../../shared/board";
import { useRoomWork, type RoomWork } from "../room-feed/use-room-work";

const NONE: RoomWork = { groupId: null, byThread: new Map(), you: null };
let current = NONE, tries = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const publish = (next: RoomWork) => { current = next; for (const listener of listeners) listener(); };

/** The team's work as every part of the window reads it. */
export const useTeamWork = (): RoomWork => useSyncExternalStore(subscribe, () => current, () => current);
/** Tests and previews show work of their own. */
export const setTeamWork = (work: RoomWork | null): void => publish(work ?? NONE);

const newer = (a: BoardItem | undefined, b: BoardItem) => (a && a.updatedAt > b.updatedAt ? a : b);

/** An item as the server just answered with it, before its own news of it arrives. */
export function keepWork(item: BoardItem): void {
  publish({ ...current, byThread: new Map(current.byThread).set(item.threadId, newer(current.byThread.get(item.threadId), item)) });
}

export function readTeamWorkAgain(): void {
  tries += 1;
  publish({ ...NONE });
}

/** Reads the team's work once for the whole window and keeps it current. */
export function useTeamWorkKeeper(): void {
  const work = useRoomWork("*", useSyncExternalStore(subscribe, () => tries, () => tries));
  useEffect(() => {
    if (work.groupId === null) return;
    publish({ ...work, byThread: new Map([...work.byThread].map(([id, item]) => [id, newer(current.byThread.get(id), item)])) });
  }, [work]);
  useEffect(() => () => publish(NONE), []);
}
