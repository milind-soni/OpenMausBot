import { useLayoutEffect, useState, type CSSProperties, type RefObject } from "react";

/** Fixed clearance between the last transcript row and the composer (Tailwind `gap-5`). */
export const TRANSCRIPT_GAP = "1.25rem";

const FALLBACK_COMPOSER_PX = 64;

export function transcriptEndPad(composerHeightPx: number): string {
  const height = Number.isFinite(composerHeightPx)
    ? Math.max(0, Math.ceil(composerHeightPx))
    : FALLBACK_COMPOSER_PX;
  return `calc(${height}px + ${TRANSCRIPT_GAP})`;
}

export function messageBoxHeight(dock: Pick<DOMRect, "bottom">, box: Pick<DOMRect, "top"> | undefined): number {
  return box ? Math.max(0, dock.bottom - box.top) : 0;
}

export function useComposerDockPad(ref: RefObject<HTMLElement | null>) {
  const [height, setHeight] = useState(0);
  const [box, setBox] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const apply = () => {
      const dock = el.getBoundingClientRect();
      setHeight(dock.height);
      setBox(messageBoxHeight(dock, el.querySelector("[data-look=composer]")?.getBoundingClientRect()));
    };
    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  const measured = height > 0 ? height : FALLBACK_COMPOSER_PX;
  const top = box > 0 ? box : measured;
  // The scroller's props for a skin that cuts the transcript off at the composer's top edge: the mark and the edge go together.
  const cut = (style?: CSSProperties) => ({ "data-composer-cut": "", style: { "--composer-top": `${top}px`, ...style } as CSSProperties });
  return { pad: transcriptEndPad(measured), height: measured, box: top, cut };
}
