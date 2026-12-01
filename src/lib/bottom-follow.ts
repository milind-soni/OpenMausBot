import { useLayoutEffect, type RefObject } from "react";

export const BOTTOM_FOLLOW_THRESHOLD = 4;

interface BottomFollowScroller {
  scrollHeight: number;
  scrollTop?: number;
  clientHeight?: number;
  scrollTo(options?: ScrollToOptions): void;
}

interface ChaseState {
  raf: number;
  lastTime: number;
  lastTop: number;
}

const chases = new WeakMap<BottomFollowScroller, ChaseState>();
const CHASE_LAMBDA = 16;
const CHASE_SNAP_PX = 0.75;

/** Cancels any active damped follow scroll on `scroller` immediately (e.g. when the reader takes over). */
export function haltBottomChase(scroller: BottomFollowScroller | null | undefined): void {
  if (!scroller) return;
  const active = chases.get(scroller);
  if (!active) return;
  cancelAnimationFrame(active.raf);
  chases.delete(scroller);
}

function canChase(scroller: BottomFollowScroller): scroller is BottomFollowScroller & { scrollTop: number; clientHeight: number } {
  return (
    typeof requestAnimationFrame === "function" &&
    typeof scroller.scrollTop === "number" &&
    typeof scroller.clientHeight === "number" &&
    scroller.clientHeight > 0
  );
}

export function followBottomGrowth(scroller: BottomFollowScroller, following: boolean, smooth = false): boolean {
  if (!following) {
    haltBottomChase(scroller);
    return false;
  }
  if (!smooth) {
    haltBottomChase(scroller);
    scroller.scrollTo({ top: scroller.scrollHeight });
    return true;
  }
  if (!canChase(scroller)) {
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
    return true;
  }
  const target = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const gap = target - scroller.scrollTop;
  if (gap <= CHASE_SNAP_PX || gap > scroller.clientHeight * 1.5) {
    haltBottomChase(scroller);
    scroller.scrollTo({ top: scroller.scrollHeight });
    return true;
  }
  if (chases.has(scroller)) return true;

  const state: ChaseState = { raf: 0, lastTime: performance.now(), lastTop: scroller.scrollTop };
  const step = (now: number) => {
    // If the reader scrolled upward since our last frame, yield control immediately.
    if (scroller.scrollTop < state.lastTop - 2) {
      chases.delete(scroller);
      return;
    }
    const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const remaining = maxTop - scroller.scrollTop;
    if (remaining <= CHASE_SNAP_PX) {
      scroller.scrollTop = maxTop;
      chases.delete(scroller);
      return;
    }
    const dt = Math.min(Math.max((now - state.lastTime) / 1000, 0.004), 0.064);
    state.lastTime = now;
    const nextTop = scroller.scrollTop + remaining * (1 - Math.exp(-CHASE_LAMBDA * dt));
    scroller.scrollTop = maxTop - nextTop <= CHASE_SNAP_PX ? maxTop : nextTop;
    state.lastTop = scroller.scrollTop;
    if (maxTop - scroller.scrollTop <= CHASE_SNAP_PX) {
      chases.delete(scroller);
      return;
    }
    state.raf = requestAnimationFrame(step);
  };
  chases.set(scroller, state);
  state.raf = requestAnimationFrame(step);
  return true;
}

/** Calls `onResize` whenever the transcript's content changes size: a reply growing inside its last row included. */
export function useBottomFollowResize(
  scrollRef: RefObject<HTMLElement | null>,
  transcriptRef: RefObject<HTMLElement | null>,
  observeKey: string | null,
  onResize: () => void,
): void {
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const transcript = transcriptRef.current;
    if (!scroller || !transcript || observeKey === null) return;

    const observer = new ResizeObserver(onResize);
    observer.observe(transcript);
    return () => {
      haltBottomChase(scroller);
      observer.disconnect();
    };
  }, [observeKey, onResize, scrollRef, transcriptRef]);
}
