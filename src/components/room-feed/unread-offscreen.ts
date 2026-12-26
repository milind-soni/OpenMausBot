import { useCallback, useLayoutEffect, useState, type RefObject } from "react";
import { flushSync } from "react-dom";

export type Band = { top: number; bottom: number };
export type HiddenMark = { dir: "above" | "below"; index: number };

/** Which way the nearest unread or waiting row that is wholly out of sight lies, and which row it is; null when every
 * marked row can be seen. The feed never moves on its own for one: the jump button says where it is. */
export function hiddenMark(view: Band, rows: readonly Band[]): HiddenMark | null {
  let best: HiddenMark | null = null;
  let bestGap = Infinity;
  rows.forEach((row, index) => {
    const above = row.bottom <= view.top, below = row.top >= view.bottom;
    if (!above && !below) return;
    const gap = above ? view.top - row.bottom : row.top - view.bottom;
    if (gap < bestGap) { best = { dir: above ? "above" : "below", index }; bestGap = gap; }
  });
  return best;
}

const MARKED = "li[data-feed-thread]:is([data-feed-mark], :has([data-feed-mark]))";

/** The feed's nearest hidden marked row, kept up to date as it scrolls, resizes and changes; `jump` brings it into
 * view. The band under the room's header (its glass bar) and the one behind the composer count as out of sight.
 * `drawEarlier`: given while a marked row lies above the rows drawn; it draws that row and answers its thread, for the jump to land on. */
export function useHiddenMark(scrollRef: RefObject<HTMLElement | null>, { changed, bottomInset, beforeJump, drawEarlier }: {
  changed: unknown; bottomInset: number; beforeJump: () => void; drawEarlier?: () => string | undefined;
}) {
  const earlier = drawEarlier !== undefined;
  const [dir, setDir] = useState<HiddenMark["dir"] | null>(null);
  const find = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller || typeof scroller.querySelectorAll !== "function") return null;
    const box = scroller.getBoundingClientRect();
    const frame = scroller.closest<HTMLElement>("[data-glass-frame]");
    const header = frame ? Number.parseFloat(getComputedStyle(frame).getPropertyValue("--glass-top")) || 0 : 0;
    const rows = [...scroller.querySelectorAll<HTMLElement>(MARKED)];
    const bands: Band[] = rows.map((row) => row.getBoundingClientRect());
    const oldest = earlier ? scroller.querySelector("ol > li")?.getBoundingClientRect().top : undefined;
    if (oldest !== undefined) bands.push({ top: oldest, bottom: oldest });
    const hit = hiddenMark({ top: box.top + header, bottom: box.bottom - bottomInset }, bands);
    return hit ? { dir: hit.dir, row: rows[hit.index] } : null;
  }, [scrollRef, bottomInset, earlier]);
  const measure = useCallback(() => setDir(find()?.dir ?? null), [find]);
  useLayoutEffect(() => {
    measure();
    const scroller = scrollRef.current;
    if (!scroller || typeof ResizeObserver === "undefined") return;
    const sizes = new ResizeObserver(measure);
    sizes.observe(scroller);
    if (scroller.firstElementChild) sizes.observe(scroller.firstElementChild);
    return () => sizes.disconnect();
  }, [measure, changed, scrollRef]);
  const jump = useCallback(() => {
    const hit = find();
    if (!hit) return;
    beforeJump();
    let row: HTMLElement | undefined = hit.row;
    if (!row && drawEarlier) {
      const threadId = flushSync(drawEarlier);
      row = [...(scrollRef.current?.querySelectorAll<HTMLElement>(MARKED) ?? [])].find((each) => each.dataset.feedThread === threadId);
    }
    row?.scrollIntoView({ block: "center" });
    measure();
  }, [find, measure, beforeJump, drawEarlier, scrollRef]);
  return { dir, measure, jump };
}
