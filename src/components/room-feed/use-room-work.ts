import { useEffect, useMemo, useState } from "react";
import type { BoardItem, BoardItemFrame, BoardListResponse } from "../../../shared/board";
import { listenLiveFrames } from "@/lib/live-events";
import { workStatus, type WorkStatus } from "@/lib/room-work";
import { api } from "@/state/api";
import type { Bot } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";

export interface RoomWork {
  groupId: string | null;
  byThread: ReadonlyMap<string, BoardItem>;
  you: string | null;
  failed?: boolean;
}

const NONE: RoomWork = { groupId: null, byThread: new Map(), you: null };
/** Every room the viewer sees, for lists that span rooms. */
const EVERY_ROOM = "*";

/** The work items of one room on a Team Cloud (GET /api/board?groupId=), or of every room the viewer sees for
 * `EVERY_ROOM`, kept current by `board.item` frames and read again after missed ones. Anywhere else there are none, and
 * nothing is asked. */
export function useRoomWork(groupId: string | null | undefined, retry = 0): RoomWork {
  const team = useStoreSelector((state) => Boolean(state.config?.team));
  const [work, setWork] = useState<RoomWork>(NONE);
  useEffect(() => {
    if (!team || !groupId) return;
    let alive = true;
    let pending: BoardItemFrame[] | null = null;
    const load = () => {
      const updates: BoardItemFrame[] = [];
      pending = updates;
      void api<BoardListResponse>(groupId === EVERY_ROOM ? "/api/board" : `/api/board?groupId=${encodeURIComponent(groupId)}`)
        .then((answer) => {
          if (!alive || pending !== updates) return;
          pending = null;
          const byThread = new Map(answer.items.map(item => [item.threadId, item]));
          for (const { threadId, item } of updates) {
            if (!item) byThread.delete(threadId);
            else if ((byThread.get(threadId)?.updatedAt ?? 0) <= item.updatedAt) byThread.set(threadId, item);
          }
          setWork({ groupId, byThread, you: answer.you ?? null });
        })
        .catch(() => {
          if (!alive || pending !== updates) return;
          pending = null;
          setWork({ ...NONE, groupId, failed: true });
        });
    };
    load();
    const stop = listenLiveFrames({
      onFrame: (frame) => {
        if (frame.kind === "team.people") { load(); return; }
        if (frame.kind !== "board.item" || (groupId !== EVERY_ROOM && frame.groupId !== groupId)) return;
        if (pending) { pending.push(frame); return; }
        setWork((current) => {
          if (current.failed) return current;
          const byThread = new Map(current.groupId === groupId ? current.byThread : []);
          if (frame.item) byThread.set(frame.threadId, frame.item);
          else byThread.delete(frame.threadId);
          return { groupId, byThread, you: current.groupId === groupId ? current.you : null };
        });
      },
      onMissedFrames: load,
    });
    return () => { alive = false; stop(); };
  }, [team, groupId, retry]);
  return team && work.groupId === groupId ? work : NONE;
}

/** Each work thread's status in every room the viewer sees, by thread: what the Inbox's thread rows say. */
export function useEveryRoomWorkStatuses(bots: readonly Pick<Bot, "id" | "name">[]): ReadonlyMap<string, WorkStatus> {
  return useRoomWorkStatuses(EVERY_ROOM, bots);
}

/** Each work thread's status in this room, by thread. */
export function useRoomWorkStatuses(groupId: string | null | undefined, bots: readonly Pick<Bot, "id" | "name">[]): ReadonlyMap<string, WorkStatus> {
  return useWorkStatuses(useRoomWork(groupId), bots);
}

export function useWorkStatuses({ byThread, you }: RoomWork, bots: readonly Pick<Bot, "id" | "name">[]): ReadonlyMap<string, WorkStatus> {
  return useMemo(() => {
    const name = (botId: string) => bots.find((bot) => bot.id === botId)?.name;
    const statuses = new Map<string, WorkStatus>();
    for (const [threadId, item] of byThread) {
      const status = workStatus(item, you, name, byThread);
      const last = item.handoff?.deliveries.at(-1);
      const delivery = item.handoff?.phase === "returned" ? last?.feedback : last?.text;
      if (status) statuses.set(threadId, delivery ? { ...status, delivery } : status);
    }
    return statuses;
  }, [byThread, you, bots]);
}
