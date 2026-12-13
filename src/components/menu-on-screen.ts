import { useLayoutEffect, useRef } from "react";

/** A menu's top edge so the whole of it stays on screen: as near `y` as fits, never closer than 8px to an edge. */
export function menuTopOnScreen(y: number, height: number, viewportHeight: number): number {
  return Math.max(8, Math.min(y, viewportHeight - height - 8));
}

/** The menu at the returned ref stays on screen once it is drawn, and while the window is resized: one that opens near
 * the bottom moves up, so its lower items never sit below the fold where a click cannot reach them. */
export function useOnScreenMenu<T extends HTMLElement>(at: { x: number; y: number } | null) {
  const ref = useRef<T | null>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || !at) return;
    const place = () => {
      const { width, height } = element.getBoundingClientRect();
      element.style.top = `${menuTopOnScreen(at.y, height, window.innerHeight)}px`;
      element.style.left = `${Math.max(8, Math.min(at.x, window.innerWidth - width - 8))}px`;
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  });
  return ref;
}
