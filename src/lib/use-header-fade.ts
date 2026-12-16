import { useEffect, useState, type RefObject } from "react";

/** How near the bottom still counts as reading the latest message. */
const AT_LATEST_PX = 8;

export const awayFromLatest = (scroller: Pick<HTMLElement, "scrollHeight" | "scrollTop" | "clientHeight">): boolean =>
  scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight >= AT_LATEST_PX;

/** The chat's header fades while the person reads back up the conversation, and comes back when the cursor moves onto it
 * (`show`) or the view returns to the latest message. `key`: the conversation; another starts with the header shown. */
export function useHeaderFade(scrollRef: RefObject<HTMLElement | null>, on: boolean, key: string): { faded: boolean; show: () => void } {
  const [faded, setFaded] = useState(false);
  useEffect(() => {
    setFaded(false);
    const scroller = scrollRef.current;
    if (!on || !scroller) return;
    const onScroll = () => setFaded(awayFromLatest(scroller));
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => scroller.removeEventListener("scroll", onScroll);
  }, [scrollRef, on, key]);
  return { faded: on && faded, show: () => setFaded(false) };
}
