import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ChromeRailState, RailStrip } from "../../electron/chrome-rail.mjs";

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

/** On the rail's own page: where it sits as a strip of tabs in the window's top bar; null at the window's left edge. */
export function useRailStrip(): RailStrip | null {
  const [strip, setStrip] = useState<RailStrip | null>(null);
  useEffect(() => bridge()?.onStrip?.(setStrip), []);
  return strip;
}

// One room at a time: the sidebar's first row while it is on screen, else the frame's top bar.
let inSidebar = 0, rooms = 0;
const roomWatchers = new Set<() => void>();
const sidebarRoomChanged = (by: number) => { inSidebar += by; for (const watcher of roomWatchers) watcher(); };

/** Whether the sidebar holds the room for the rail's tabs, so the frame's top bar keeps none. */
export function useTabsInSidebar(): boolean {
  return useSyncExternalStore((watcher) => { roomWatchers.add(watcher); return () => { roomWatchers.delete(watcher); }; }, () => inSidebar > 0, () => false);
}

/** The room the page leaves for the rail's tabs: main is told where it is, and again whenever it moves or resizes, and
 * puts the rail's own view there. */
export function useTabsRoom(on: boolean, sidebar = false) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const room = ref.current, top = bridge()?.top;
    if (!on || !room || !top) return;
    rooms += 1;
    if (sidebar) sidebarRoomChanged(1);
    let live = true;
    const measure = () => { if (!live || (!sidebar && inSidebar > 0)) return; const box = room.getBoundingClientRect(); void top({ x: box.left, y: box.top, width: box.width, height: box.height }).catch(() => {}); };
    // Taking the strip moves this page over (the rail's column gives its width back) without resizing the room, which no
    // observer reports: measure again once that has settled. Main ignores a room it already has.
    const say = () => { measure(); for (const wait of [60, 250, 700]) window.setTimeout(measure, wait); };
    say();
    const watch = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(say);
    watch?.observe(room);
    window.addEventListener("resize", say);
    return () => {
      live = false; watch?.disconnect(); window.removeEventListener("resize", say);
      rooms -= 1;
      if (sidebar) sidebarRoomChanged(-1);
      // After the other room has had its turn to take over: the rail goes back to the window's edge only when none did.
      window.setTimeout(() => { if (!rooms) void top(null).catch(() => {}); }, 0);
    };
  }, [on, sidebar]);
  return ref;
}

/** Whether the page beside the rail draws the window's frame: main puts the traffic lights in its top bar, or back where
 * the window keeps them without it. */
export function sayFrameDrawn(drawn = true): void {
  void bridge()?.drawsFrame?.(drawn)?.catch(() => {});
}

/** From the person's click: main hides or shows the rail, and this desktop keeps the choice. */
export function setChromeRailHidden(hidden: boolean): void {
  const rail = bridge(), before = current;
  if (!rail?.setHidden || !before) return;
  publish({ ...before, hidden });
  void rail.setHidden(hidden).then(publish, () => publish(before));
}
