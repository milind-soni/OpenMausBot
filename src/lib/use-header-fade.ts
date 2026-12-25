import { useEffect, useRef, useState, type RefObject } from "react";

/** How near the bottom still counts as reading the latest message. */
const AT_LATEST_PX = 8;

export const awayFromLatest = (scroller: Pick<HTMLElement, "scrollHeight" | "scrollTop" | "clientHeight">): boolean =>
  scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight >= AT_LATEST_PX;

/** The chat's header fades while the person reads back up the conversation, and comes back when the cursor moves onto it
 * (`show`) or the view returns to the latest message. `key`: the conversation; another starts with the header shown.
 * `trailing`: the view is following a reply being written. It lags behind the growing text and jumps when rows come and
 * go, so its scrolling says nothing about the person, and the header stays shown until they take the view over. */
export function useHeaderFade(scrollRef: RefObject<HTMLElement | null>, on: boolean, key: string, trailing: boolean): { faded: boolean; show: () => void } {
  const [faded, setFaded] = useState(false);
  const trailingNow = useRef(trailing);
  trailingNow.current = trailing;
  useEffect(() => {
    setFaded(false);
    const scroller = scrollRef.current;
    if (!on || !scroller) return;
    const onScroll = () => {
      if (!trailingNow.current) setFaded(awayFromLatest(scroller));
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => scroller.removeEventListener("scroll", onScroll);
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
