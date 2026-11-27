import { roomFeedEnabled } from "@/lib/feature-flags";
import { roomFeedShows, type FeedRoom } from "@/lib/room-feed";
import { SIDEBAR_INLINE, useMediaQuery } from "@/lib/use-media-query";
import { useStoreSelector } from "@/state/store-select";

/** Whether this server has the room feed (roomFeedEnabled): an older one keeps every room's single transcript. */
export function useRoomFeedHere(): boolean {
  return useStoreSelector((state) => roomFeedEnabled(state.config));
}

export function useRoomFeed(group: FeedRoom | undefined): boolean {
  const config = useStoreSelector((state) => state.config);
  const wide = useMediaQuery(SIDEBAR_INLINE, true);
  return roomFeedShows(config, group, wide);
}
