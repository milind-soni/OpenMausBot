import { useEffect, useRef, useState, type RefObject } from "react";
import type { TabsRoom } from "../../electron/chrome-rail.mjs";

const bridge = () => (typeof window === "undefined" ? undefined : window.ogb?.rail);

export const railTabsSupported = (): boolean => typeof bridge()?.tabs === "function";

/** On the rail's own page: where it sits as tabs in the top bar of the page beside it; null without a tab strip. */
export function useRailTabs(): TabsRoom | null {
  const [room, setRoom] = useState<TabsRoom | null>(null);
  useEffect(() => bridge()?.onTabs?.(setRoom), []);
  return room;
}

/** The element this page leaves empty in its top bar for the places' tabs: main hears where it is, again whenever it
 * resizes, and that there is none while `on` is false or once it goes. */
export function useTabsRoom(on: boolean): RefObject<HTMLDivElement | null> {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const tell = bridge()?.tabs;
    if (!tell) return;
    const say = (room: TabsRoom | null) => void tell(room).catch(() => {});
    const room = ref.current;
    if (!on || !room) { say(null); return; }
    const measure = () => { const box = room.getBoundingClientRect(); say({ x: box.left, width: box.width, height: box.height }); };
    measure();
    const watch = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    watch?.observe(room);
    window.addEventListener("resize", measure);
    return () => {
      watch?.disconnect();
      window.removeEventListener("resize", measure);
      if (!document.querySelector("[data-frame-tabs-room]")) say(null);
    };
  }, [on]);
  return ref;
}

/** Whether the page beside the rail draws the window's frame, and how tall its top bar is: main puts the traffic lights
 * in that bar, or back where the window keeps them without it. */
export function sayFrameDrawn(drawn = true, height?: number): void {
  void bridge()?.drawsFrame?.(drawn, height)?.catch(() => {});
}
