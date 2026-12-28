import { useEffect, useRef, useState, type RefObject } from "react";
import type { ChromeRailState, TabsRoom } from "../../electron/chrome-rail.mjs";

let current: ChromeRailState | null = null;
let started = false;
const listeners = new Set<(state: ChromeRailState | null) => void>();

const bridge = () => (typeof window === "undefined" ? undefined : window.ogb?.rail);

function publish(next: ChromeRailState | null) {
  current = next;
  for (const listener of listeners) listener(current);
}

function start() {
  const rail = bridge();
  if (started || !rail?.state) return;
  started = true;
  rail.onState?.(publish);
  void rail.state().then(publish, () => publish(null));
}

/** The window's own rail of places, as the page beside it knows it: null in a browser, on an older app or on a page that
 * isn't beside it. Asking offers this page's button that hides and shows it. */
export function useChromeRail(): ChromeRailState | null {
  const [state, setState] = useState(current);
  useEffect(() => {
    listeners.add(setState);
    start();
    setState(current);
    return () => { listeners.delete(setState); };
  }, []);
  return state;
}

/** On the rail's own page: whether the page beside it draws the window's frame, as main hears from each of its documents.
 * The window opens framed. */
export function useBesideFramed(): boolean {
  const [framed, setFramed] = useState(true);
  useEffect(() => bridge()?.onFramed?.(setFramed), []);
  return framed;
}

/** Whether this app can put the places as tabs in this page's top bar: an older app keeps the rail at the window's edge. */
export const railTabsSupported = (): boolean => typeof bridge()?.tabs === "function";

/** On the rail's own page: where it sits as tabs in the top bar of the page beside it; null at the window's left edge. */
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

/** From the person's click: main hides or shows the rail, and this desktop keeps the choice. */
export function setChromeRailHidden(hidden: boolean): void {
  const rail = bridge(), before = current;
  if (!rail?.setHidden || !before) return;
  publish({ ...before, hidden });
  void rail.setHidden(hidden).then(publish, () => publish(before));
}
