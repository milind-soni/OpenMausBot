import { useLayoutEffect, useRef, useState, type RefObject } from "react";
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

/** The transcript's scroller around a row. */
const scrollerOf = (el: HTMLElement | null): HTMLElement | null => el?.closest<HTMLElement>(".glass-scroller") ?? null;

/** Room beside the reply column for the open button, so it never covers the page. */
const GUTTER_PX = 52;

/** Whether the reply column has room at its end for the open button. */
export function useFitGutter(row: RefObject<HTMLElement | null>, on: boolean): boolean {
  const [room, setRoom] = useState(false);
  useLayoutEffect(() => {
    const el = row.current, scroller = scrollerOf(el);
    if (!on || !el || !scroller) return;
    const check = () => {
      const box = el.getBoundingClientRect(), outer = scroller.getBoundingClientRect();
      setRoom(outer.right - box.right >= GUTTER_PX);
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

/** A row whose height changes while it sits above what the person is reading moves the transcript by as much, so the
 * reading place stays put (the scroller turns the browser's own anchoring off). A following transcript is left to
 * bottom-follow. */
export function useHoldReadingPlace(row: RefObject<HTMLElement | null>, height: number): void {
  const last = useRef<number | null>(null);
  useLayoutEffect(() => {
    const was = last.current;
    last.current = height;
    const el = row.current, scroller = scrollerOf(el);
    if (was === null || was === height || !el || !scroller) return;
    const box = el.getBoundingClientRect(), outer = scroller.getBoundingClientRect();
    const atEnd = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 2 + Math.max(0, height - was);
    // Only a row that ends above the top of the view moves what is read; at the end, bottom-follow keeps the end.
    if (atEnd || box.bottom > outer.top + 1) return;
    scroller.scrollTop += height - was;
  }, [row, height]);
}

/** A page whose size nothing knows is shown once its frame says it; a page that never says (its View never started
 * talking) is shown at its starting height once it has loaded and drawn: three frames after its load, never on a clock. */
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

/** The open button: in the gutter beside the page when there is room; else over its corner, shown to the keyboard only
 * (a click anywhere on the page opens it). 36 px to touch. */
export function fitOpenClass(gutter: boolean): string {
  return cn(
    "absolute top-0 inline-flex h-9 w-9 items-center justify-center rounded-lg text-ink-secondary transition-opacity duration-150 hover:bg-ink/[0.06] hover:text-ink focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus motion-reduce:transition-none",
    gutter ? "-end-11 opacity-0 group-hover/fit:opacity-100 pointer-coarse:opacity-100" : "end-1 top-1 bg-composer/90 opacity-0 pointer-events-none focus-visible:pointer-events-auto",
  );
}
