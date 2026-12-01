import { useCallback, useMemo, useRef } from "react";
import type { Bot, Group } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import { RoomComposer } from "../bot-access/RoomComposer";
import { feedDraftThread, startFeedThread } from "./start-thread";

export function FeedComposer({ group, members }: { group: Group; members: Bot[] }) {
  const dispatch = useStoreDispatch();
  const host = useRef<HTMLDivElement>(null);
  const draft = useMemo<Group>(() => ({ ...group, threadId: feedDraftThread(group.id), messages: [], hasMore: false, working: false, busyBotId: null,
    turnStartedAt: null, pinnedMessageId: undefined, queue: [] }), [group]);
  const send = useCallback((action: Parameters<NonNullable<Parameters<typeof RoomComposer>[0]["onSendGroup"]>>[0]) => {
    const stillOpen = () => host.current?.isConnected && !host.current.closest("[inert]");
    void startFeedThread(action, (next) => {
      if (next.type !== "openForkPanel" || stillOpen()) dispatch(next);
    });
  }, [dispatch]);
  return <div ref={host} data-room-feed-composer=""><RoomComposer group={draft} members={members} onSendGroup={send} /></div>;
}
