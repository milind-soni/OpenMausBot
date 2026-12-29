import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { cn } from "@/lib/cn";
import { rowGrown } from "@/lib/row-growth";

/** The row's width, read before the first paint and followed after, so a page this browser has seen opens at its height. */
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

/** Room beside the reply column for the open button, so it never covers the page. */
const GUTTER_PX = 52;

/** Whether the reply column has room at its end for the open button. */
export function useFitGutter(row: RefObject<HTMLElement | null>, on: boolean): boolean {
  const [room, setRoom] = useState(false);
  useLayoutEffect(() => {
    const el = row.current, scroller = el?.closest<HTMLElement>(".glass-scroller");
    if (!on || !el || !scroller) return;
    const check = () => {
      const box = el.getBoundingClientRect(), outer = scroller.getBoundingClientRect();
      const free = getComputedStyle(el).direction === "rtl" ? box.left - outer.left : outer.right - box.right;
      setRoom(free >= GUTTER_PX);
    };
    check();
    if (typeof ResizeObserver === "undefined") return;
    const sized = new ResizeObserver(check);
    sized.observe(scroller);
    sized.observe(el);
    return () => sized.disconnect();
  }, [row, on]);
  return room;
}

/** Tells the transcript each time the row's height changes, so a row above the reader does not move what they read.
 * `height` is null until the row's size is settled (its width read): its first size is not a change. */
export function useHoldReadingPlace(row: RefObject<HTMLElement | null>, height: number | null): void {
  const last = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (height === null) return;
    const was = last.current;
    last.current = height;
    if (row.current && was !== null && was !== height) rowGrown(row.current, height - was);
  }, [row, height]);
}

/** A page whose size nothing knows is shown once its frame says it; a page that never says is shown at its starting
 * height once it has loaded and drawn: three frames after its load (one whose View never started talking), or three more
 * once it has (one that started but never said its size). Never on a clock. */
export function afterLoadDrawn(then: () => void): () => void {
  let raf = 0, left = 3, stopped = false;
  const step = () => {
    if (stopped) return;
    if (--left <= 0) return then();
    raf = requestAnimationFrame(step);
  };
  if (typeof requestAnimationFrame !== "function") { then(); return () => {}; }
  raf = requestAnimationFrame(step);
  return () => { stopped = true; cancelAnimationFrame(raf); };
}

/** A quiet block at the page's height while its frame is away (the pool lent its slot to a row in view); it is drawn
 * again before it is scrolled to. Opacity only, still under reduced motion. */
export function FitSkeleton() {
  return <div data-page-skeleton aria-hidden="true" className="pointer-events-none absolute inset-0 rounded-xl bg-ink/[0.045]" />;
}

/** The page's frame fades in as it goes in, once; opacity only, so the fade costs no layout. */
export const FIT_FRAME = "transition-opacity duration-75 ease-out motion-reduce:transition-none";

/** The open button: in the gutter beside the page when there is room, else over its corner. A click on a chart that is
 * all canvas is the chart's own, so the page itself cannot be the only way in. */
export function fitOpenClass(gutter: boolean): string {
  return cn(
    "absolute top-0 inline-flex size-9 items-center justify-center rounded-lg text-ink-secondary opacity-0 transition-opacity duration-150 touch:before:absolute touch:before:-inset-1 group-hover/fit:opacity-100 touch:opacity-100 hover:bg-ink/[0.06] hover:text-ink focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus motion-reduce:transition-none",
    gutter ? "-end-11" : "end-1 top-1 bg-composer/90 hover:bg-composer",
  );
}
