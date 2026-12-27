import { useCallback, useLayoutEffect, useReducer, useRef, type RefObject } from "react";
import type { FeedItem } from "@/lib/room-thread-close";
import type { FeedRowData } from "./RoomFeedRow";

/** The newest rows a room opens with: several screens of them, even on a tall display. */
export const FEED_WINDOW_FIRST = 40;
export const FEED_WINDOW_STEP = 10;
/** How far from the top, in views, the next older rows are drawn, so they land before the reader gets there. */
const STEP_AHEAD_VIEWS = 1.5;
const STEP_AHEAD_MIN_PX = 250;
/** Older rows drawn above a row that is jumped to, so it does not land at the very top. */
const ROWS_ABOVE_JUMP = 5;

type Item = FeedItem<FeedRowData>;
/** `view`: which list was drawn (all threads or the pinned ones); each starts from its own newest rows. */
interface Drawn { view: string; start: number; first: string | undefined }

const firstThread = (item: Item | undefined) => (item?.kind === "fold" ? item.threadIds[0] : item?.row.threadId);
const holds = (item: Item, threadId: string) => (item.kind === "fold" ? item.threadIds.includes(threadId) : item.row.threadId === threadId);

/** The first item to draw: always the newest FEED_WINDOW_FIRST, and what was drawn while threads come, go, fold or unfold. */
export function feedWindowStart(items: readonly Item[], drawn: Omit<Drawn, "view"> | null): number {
  const newest = Math.max(0, items.length - FEED_WINDOW_FIRST);
  if (!drawn) return newest;
  const kept = drawn.first === undefined ? -1 : items.findIndex((item) => holds(item, drawn.first!));
  return Math.min(kept >= 0 ? kept : drawn.start, newest);
}

/** Draws the newest rows of a room's feed, and older ones as the reader nears the top, where the view holds still. */
export function useFeedWindow(items: readonly Item[] | null, view: string, scrollRef: RefObject<HTMLElement | null>) {
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  const drawn = useRef<Drawn | null>(null);
  const rowTopsBeforeDraw = useRef<Array<{ row: Element; top: number }> | null>(null);
  const start = items ? feedWindowStart(items, drawn.current?.view === view ? drawn.current : null) : 0;
  const latest = useRef({ items, view, start });
  const topInFeed = useCallback((row: Element) => row.getBoundingClientRect().top + (scrollRef.current?.scrollTop ?? 0), [scrollRef]);

  const drawFrom = useCallback((next: number) => {
    const { items: shown, view: shownView } = latest.current;
    if (!shown) return;
    rowTopsBeforeDraw.current = [...(scrollRef.current?.querySelectorAll("li[data-feed-thread]") ?? [])].map((row) => ({ row, top: topInFeed(row) }));
    drawn.current = { view: shownView, start: next, first: firstThread(shown[next]) };
    redraw();
  }, [scrollRef, topInFeed]);

  const extend = useCallback(() => {
    const scroller = scrollRef.current, from = latest.current.start;
    if (!scroller || from === 0 || rowTopsBeforeDraw.current) return;
    if (scroller.scrollTop < Math.max(STEP_AHEAD_MIN_PX, scroller.clientHeight * STEP_AHEAD_VIEWS)) drawFrom(Math.max(0, from - FEED_WINDOW_STEP));
  }, [scrollRef, drawFrom]);

  useLayoutEffect(() => {
    latest.current = { items, view, start };
    drawn.current = items && { view, start, first: firstThread(items[start]) };
    const before = rowTopsBeforeDraw.current, scroller = scrollRef.current;
    rowTopsBeforeDraw.current = null;
    if (!before || !scroller) return;
    const anchor = before.find(({ row }) => row.isConnected);
    if (anchor) scroller.scrollTop += topInFeed(anchor.row) - anchor.top;
    const fillsPane = scroller.scrollHeight > scroller.clientHeight;
    if (!fillsPane) extend();
  });

  const marked = items ? items.slice(0, start).findLastIndex((item) => item.kind === "row" && item.row.mark !== null) : -1;
  const drawMarked = useCallback(() => {
    if (marked < 0) return undefined;
    drawFrom(Math.max(0, marked - ROWS_ABOVE_JUMP));
    return firstThread(latest.current.items?.[marked]);
  }, [marked, drawFrom]);

  return { items: items && (start === 0 ? items : items.slice(start)), extend, markedEarlier: marked >= 0, drawMarked };
}
