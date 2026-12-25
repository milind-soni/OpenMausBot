import { useEffect, useSyncExternalStore } from "react";

import type { BoardItem } from "../../../shared/board";
import { useRoomWork, type RoomWork } from "../room-feed/use-room-work";

const NONE: RoomWork = { groupId: null, byThread: new Map(), you: null };
let current = NONE, tries = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const publish = (next: RoomWork) => { current = next; for (const listener of listeners) listener(); };

export const useTeamWork = (): RoomWork => useSyncExternalStore(subscribe, () => current, () => current);

const RETRY_MS = 10_000;

const newer = (a: BoardItem | undefined, b: BoardItem) => (a && a.updatedAt > b.updatedAt ? a : b);

/** An item as the server just answered with it, before its own news of it arrives. */
export function keepWork(item: BoardItem): void {
  publish({ ...current, byThread: new Map(current.byThread).set(item.threadId, newer(current.byThread.get(item.threadId), item)) });
}

const readAgain = () => { tries += 1; publish({ ...current }); };

export function readTeamWorkAgain(): void {
  current = NONE;
  readAgain();
}

export function useTeamWorkKeeper(): void {
  const work = useRoomWork("*", useSyncExternalStore(subscribe, () => tries, () => tries));
  useEffect(() => {
    if (work.groupId === null) return;
    if (!work.failed) {
      publish({ ...work, byThread: new Map([...work.byThread].map(([id, item]) => [id, newer(current.byThread.get(id), item)])) });
      return;
    }
    if (!current.you) publish({ ...current, groupId: work.groupId, failed: true });
    const later = setTimeout(readAgain, RETRY_MS);
    return () => clearTimeout(later);
  }, [work]);
  useEffect(() => () => publish(NONE), []);
}
