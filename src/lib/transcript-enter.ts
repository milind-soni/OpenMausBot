import { useLayoutEffect, useRef, type RefObject } from "react";
import { reducedMotion } from "@/components/MenuMotion";

const SETTLE_MS = 110;
const SETTLE_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";

/**
 * Plays a brief subtle settle on the transcript container whenever the displayed thread changes,
 * without remounting the scroller or disturbing scroll restoration.
 */
export function useTranscriptEnter(ref: RefObject<HTMLElement | null>, key: string): void {
  const prevKey = useRef<string | null>(null);
  const animRef = useRef<Animation | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    const previous = prevKey.current;
    prevKey.current = key;
    if (!el || previous === null || previous === key || reducedMotion() || typeof el.animate !== "function") return;
    animRef.current?.cancel();
    const anim = el.animate(
      [
        { opacity: 0.78, transform: "translateY(4px)" },
        { opacity: 1, transform: "translateY(0px)" },
      ],
      { duration: SETTLE_MS, easing: SETTLE_EASE },
    );
    anim.finished?.catch(() => {});
    animRef.current = anim;
  }, [ref, key]);
}
