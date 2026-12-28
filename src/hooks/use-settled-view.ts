import { useCallback, useEffect, useRef } from "react";
import { useStableCallback } from "./use-stable-callback";

const SETTLED_MS = 1_000;

/** Whether what `shown` shows has been on the screen for a second, asked at each press that can change something.
 * Security: another page can put this one under someone's pointer in the middle of a double click. The second starts again
 * each time the tab comes back; `onRestored` is called when the browser's Back button brings the page back as it was left. */
export function useSettledView(shown: boolean, onRestored: () => void): () => boolean {
  const since = useRef(Infinity);
  const restored = useStableCallback(onRestored);
  useEffect(() => {
    if (!shown) return;
    const start = () => { since.current = performance.now(); };
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      start();
      restored();
    };
    start();
    document.addEventListener("visibilitychange", start);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      since.current = Infinity;
      document.removeEventListener("visibilitychange", start);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [shown, restored]);
  return useCallback(() => document.visibilityState === "visible" && performance.now() - since.current >= SETTLED_MS, []);
}
