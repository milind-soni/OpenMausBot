import { useCallback, useEffect, useMemo } from "react";
import { roomRespondersForComposer } from "@/lib/group-routing";
import { t } from "@/lib/i18n";
import { focusFeedComposer, takeFeedComposerWanted } from "@/lib/room-feed";
import { useTeamShell } from "@/lib/team-shell";
import type { Bot, Group } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import { RoomComposer } from "../bot-access/RoomComposer";
import { feedDraftThread, startFeedThread } from "./start-thread";

/** The composer under a room's feed: every line sent here starts a new thread. Its draft is the feed's own, never tied
 * to a thread that is working. */
export function FeedComposer({ group, members, onPending, onStarted }: {
  group: Group;
  members: Bot[];
  /** The line on its way, or null once it can't be: the draft is back in the composer. */
  onPending: (text: string | null) => void;
  onStarted: (threadId: string) => void;
}) {
  const dispatch = useStoreDispatch();
  const draft = useMemo<Group>(() => ({ ...group, threadId: feedDraftThread(group.id), messages: [], hasMore: false, working: false, busyBotId: null,
    turnStartedAt: null, pinnedMessageId: undefined, queue: [] }), [group]);
  const shell = useTeamShell();
  const send = useCallback((action: Parameters<NonNullable<Parameters<typeof RoomComposer>[0]["onSendGroup"]>>[0]) => {
    onPending(action.text);
    const failed = () => { action.onError?.(); onPending(null); };
    // Between people alone nothing is coming that the feed itself does not show.
    const answered = action.mode === "goal" || roomRespondersForComposer(action.text, members, group, action.mentions).length > 0;
    void startFeedThread({ ...action, onError: failed }, dispatch, undefined, shell ? { quiet: !answered, failed: t("direct.notSent") } : {}).then((threadId) => { if (threadId) onStarted(threadId); });
  }, [dispatch, group, members, onPending, onStarted, shell]);
  useEffect(() => {
    if (takeFeedComposerWanted(group.id)) requestAnimationFrame(() => focusFeedComposer(group.id));
  }, [group.id]);
  return (
    <div data-room-feed-composer="">
      <RoomComposer group={draft} members={members} onSendGroup={send} />
    </div>
  );
}
