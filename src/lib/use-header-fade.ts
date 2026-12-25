import { useEffect, useRef, useState, type RefObject } from "react";

/** How near the bottom still counts as reading the latest message. */
const AT_LATEST_PX = 8;

export const awayFromLatest = (scroller: Pick<HTMLElement, "scrollHeight" | "scrollTop" | "clientHeight">): boolean =>
  scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight >= AT_LATEST_PX;

/** How long after Shift+Space the view may start to move up: the reply's own scrolling can come first. */
const KEY_SCROLL_MS = 1000;

const KEEPS_SPACE = "input, textarea, select, button, [contenteditable]";

/** The chat's header fades while the person reads back up the conversation, and comes back when the cursor moves onto it
 * (`show`) or the view returns to the latest message. `key`: the conversation; another starts with the header shown.
 * `trailing`: the view is following a reply being written. It lags behind the growing text and jumps when rows come and
 * go, so its scrolling says nothing about the person, and the header stays shown until they scroll up themselves. */
export function useHeaderFade(scrollRef: RefObject<HTMLElement | null>, on: boolean, key: string, trailing: boolean): { faded: boolean; show: () => void } {
  const [faded, setFaded] = useState(false);
  const trailingNow = useRef(trailing);
  trailingNow.current = trailing;
  useEffect(() => {
    setFaded(false);
    const scroller = scrollRef.current;
    if (!on || !scroller) return;
    // Shift+Space and a dragged selection scroll up while the view still counts as following.
    let readingBack = false;
    let personMayScrollUntil = 0;
    let lastTop = scroller.scrollTop;
    const onScroll = () => {
      const trails = trailingNow.current;
      if (trails && !readingBack && performance.now() > personMayScrollUntil) return;
      const up = scroller.scrollTop < lastTop;
      lastTop = scroller.scrollTop;
      if (trails && !readingBack && !up) return;
      const away = awayFromLatest(scroller);
      readingBack = trails && (away || up);
      setFaded(away);
    };
    const onPointerDown = () => {
      personMayScrollUntil = Infinity;
      lastTop = scroller.scrollTop;
    };
    const onPointerEnd = () => { personMayScrollUntil = 0; };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== " " || !event.shiftKey || event.defaultPrevented || !trailingNow.current) return;
      if (event.target instanceof Element && event.target.closest(KEEPS_SPACE)) return;
      personMayScrollUntil = performance.now() + KEY_SCROLL_MS;
      lastTop = scroller.scrollTop;
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    scroller.addEventListener("pointerdown", onPointerDown, { passive: true });
    window.addEventListener("pointerup", onPointerEnd, true);
    window.addEventListener("pointercancel", onPointerEnd, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      scroller.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointerup", onPointerEnd, true);
      window.removeEventListener("pointercancel", onPointerEnd, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [scrollRef, on, key]);
  useEffect(() => {
    if (!trailing) return;
    setFaded(false);
    return () => {
      // The scroll that took the view over can come before this render does.
      if (scrollRef.current) setFaded(awayFromLatest(scrollRef.current));
    };
  }, [scrollRef, trailing]);
  return { faded: on && faded, show: () => setFaded(false) };
}
