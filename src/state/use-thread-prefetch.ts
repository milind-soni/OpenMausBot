import { useEffect, useLayoutEffect, useMemo, useSyncExternalStore, type FocusEvent, type PointerEvent } from "react";
import { isPlaceId } from "../../shared/place-ids";
import { meteredConnection } from "@/lib/connection";
import { api } from "./api";
import { createThreadPrefetch, type PrefetchedPage } from "./thread-prefetch";
import { SWITCH_MESSAGE_COUNT, type AppState, type Bot } from "./store";

let readPageState: (() => AppState | null) | null = null;

/** The bot link's wire address for another computer's bot listed here: `link-<place key>-<its id>`. */
const fromAnotherComputer = (botId: string): boolean => botId.startsWith("link-");

/** Live page, a visible page on an unmetered link, and an owner of this server's own: a bot or room shown from
 * another place or another computer is never read ahead, so a hover never reaches past this server or opens a link. */
export function readAheadAllowed(state: AppState | null, ownerId: string, metered = meteredConnection()): boolean {
  if (!state || state.hydrated !== true || metered || isPlaceId(ownerId) || fromAnotherComputer(ownerId)) return false;
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

/** A bot or room listed on this page, not moved away, that may be read ahead now. */
export function ownerMayReadAhead(state: AppState | null, ownerId: string, metered = meteredConnection()): boolean {
  if (!state || !readAheadAllowed(state, ownerId, metered)) return false;
  return state.bots.some((bot) => bot.id === ownerId && !bot.movedTo) || state.groups.some((group) => group.id === ownerId);
}

export const ownerMayReadAheadHere = (ownerId: string): boolean => ownerMayReadAhead(readPageState?.() ?? null, ownerId);

/** Another conversation of a bot of this server's own that still exists, and not moved away. */
export function mayReadAhead(state: AppState | null, ownerId: string, threadId: string, metered = meteredConnection()): boolean {
  if (!state || !readAheadAllowed(state, ownerId, metered)) return false;
  const bot = state.bots.find((candidate) => candidate.id === ownerId);
  return Boolean(bot && !bot.movedTo && bot.threadId !== threadId && bot.tasks?.some((task) => task.threadId === threadId));
}

export const threadPrefetch = createThreadPrefetch({
  read: (threadId, signal) => api<PrefetchedPage>(`/api/threads/${encodeURIComponent(threadId)}/messages?limit=${SWITCH_MESSAGE_COUNT}`, { background: true, signal }),
  allowed: (ownerId, threadId) => mayReadAhead(readPageState?.() ?? null, ownerId, threadId),
  now: () => Date.now(),
  later: (run, ms) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
});

/** Hover and focus on a conversation's row. Touch has no hover: a tap is already the open. */
export function readAheadIntent(ownerId: string, threadId: string) {
  return {
    onPointerEnter: (event: PointerEvent) => {
      if (event.pointerType !== "touch") threadPrefetch.intend(ownerId, threadId);
    },
    onPointerLeave: () => threadPrefetch.leave(threadId),
    onFocus: (_event: FocusEvent) => threadPrefetch.intend(ownerId, threadId),
    onBlur: () => threadPrefetch.leave(threadId),
  };
}

/**
 * The chat to draw while a switch to another conversation is answered: the conversation itself from its page read
 * ahead, if there is one, so the switch paints at once; the live answer then lands on the same rows.
 */
export function usePrefetchedSwitch(bot: Bot | undefined): Bot | undefined {
  const target = bot?.switchingTo !== undefined && bot.switchingTo !== bot.threadId ? bot.switchingTo : null;
  const page = useSyncExternalStore(threadPrefetch.subscribe, () => (target ? threadPrefetch.peek(target) : undefined), () => undefined);
  useEffect(() => (target ? threadPrefetch.want(target) : undefined), [target]);
  return useMemo(() => (bot && target && page
    ? { ...bot, threadId: target, messages: page.messages, hasMore: Boolean(page.hasMore), activeLeafId: page.activeLeafId ?? null,
        // The page says nothing of the previous conversation's turn: draw the target idle, as newChatBot does.
        busy: false, activity: undefined, turnStartedAt: null, waitingForTeammates: false, pinnedMessageId: undefined }
    : bot), [bot, target, page]);
}

/** Hands the read-ahead the page's state, which a hover reads from outside React. */
export function useReadAhead(source: AppState | (() => AppState)): void {
  useLayoutEffect(() => {
    readPageState = typeof source === "function" ? source : () => source;
  });
}
