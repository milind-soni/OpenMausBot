import { useEffect, useLayoutEffect, useState, type RefObject } from "react";
import { cn } from "@/lib/cn";

/** The height a page in the reply takes at `width`, from the heights the server measured before it was shown: exact at
 * a measured width, a straight line between the two around it, the nearest end outside them. */
export function fitHeightFor(heights: ReadonlyArray<readonly [number, number]> | undefined, width: number): number | undefined {
  if (!heights?.length || !(width > 0)) return undefined;
  const first = heights[0]!, last = heights[heights.length - 1]!;
  if (width <= first[0]) return Math.ceil(first[1]);
  if (width >= last[0]) return Math.ceil(last[1]);
  for (let i = 1; i < heights.length; i++) {
    const [w1, h1] = heights[i]!, [w0, h0] = heights[i - 1]!;
    if (width <= w1) return Math.ceil(h0 + ((h1 - h0) * (width - w0)) / (w1 - w0));
  }
  return Math.ceil(last[1]);
}

/** The row's width, read before the first paint and followed after, so a measured page opens at its height. */
export function useRowWidth(row: RefObject<HTMLElement | null>, on: boolean): number | null {
  const [width, setWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = row.current;
    if (!on || !el) return;
    setWidth(el.clientWidth || null);
    if (typeof ResizeObserver === "undefined") return;
    const sized = new ResizeObserver(([entry]) => { if (entry) setWidth(Math.round(entry.contentRect.width) || null); });
    sized.observe(el);
    return () => sized.disconnect();
  }, [row, on]);
  return width;
}

/** How long a page of unknown size may take no room before its placeholder shows at the starting height. */
export const FIT_SLOW_MS = 1_000;

/** True once `waiting` has held for FIT_SLOW_MS. */
export function useFitSlow(waiting: boolean): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!waiting) { setSlow(false); return; }
    const timer = setTimeout(() => setSlow(true), FIT_SLOW_MS);
    return () => clearTimeout(timer);
  }, [waiting]);
  return slow;
}

/** How long a page stays hidden behind its placeholder waiting to say its size, before it is shown anyway. */
export const FIT_REVEAL_MS = 1_200;
/** A placeholder waits this long before it shows, so a page that loads fast never flashes one. */
export const FIT_SKELETON_DELAY_MS = 150;

/** Whether the page is shown: once its frame has said its height (or after FIT_REVEAL_MS), on the next frame, so the
 * page fades in at its final size and nothing under it moves. */
export function useFitReveal(frameKey: string | undefined, sized: boolean, start: boolean): boolean {
  const [shown, setShown] = useState(start);
  const [forKey, setForKey] = useState(frameKey);
  if (forKey !== frameKey) {
    setForKey(frameKey);
    if (!start) setShown(false);
  }
  useEffect(() => {
    if (shown || !frameKey) return;
    if (sized) {
      const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame(() => setShown(true)) : undefined;
      if (raf === undefined) setShown(true);
      return () => { if (raf !== undefined) cancelAnimationFrame(raf); };
    }
    const timer = setTimeout(() => setShown(true), FIT_REVEAL_MS);
    return () => clearTimeout(timer);
  }, [shown, sized, frameKey]);
  return shown;
}

/** A quiet block where the page will be, at its height: it shows after FIT_SKELETON_DELAY_MS and breathes with opacity
 * only (no layout or paint work), still under reduced motion. */
export function FitSkeleton({ hidden }: { hidden: boolean }) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (hidden) return;
    const timer = setTimeout(() => setLate(true), FIT_SKELETON_DELAY_MS);
    return () => clearTimeout(timer);
  }, [hidden]);
  return (
    <div data-page-skeleton aria-hidden="true"
      className={cn("pointer-events-none absolute inset-0 rounded-xl bg-ink/[0.045] transition-opacity duration-200 motion-reduce:transition-none",
        late && !hidden ? "opacity-100 animate-pulse motion-reduce:animate-none" : "opacity-0")} />
  );
}

/** The page's frame fades in over its placeholder; opacity only, so the fade costs no layout. */
export const FIT_FRAME = "transition-opacity duration-200 ease-out motion-reduce:transition-none";
