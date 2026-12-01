import { useLayoutEffect, useRef, type RefObject } from "react";
import { reducedMotion } from "./MenuMotion";

const GLIDE_MS = 160;
const GLIDE_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
const MAX_GLIDE_PX = 520;

interface RectSnapshot {
  top: number;
  left: number;
  width: number;
  height: number;
  radius: string;
}

function measureVisible(el: HTMLElement, bounds: DOMRect): RectSnapshot | null {
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  if (rect.bottom < bounds.top || rect.top > bounds.bottom) return null;
  return {
    top: rect.top,
    left: rect.left,
    width: rect.width,
    height: rect.height,
    radius: getComputedStyle(el).borderRadius || "8px",
  };
}

/**
 * Animates a lightweight transient highlight pill from the previous active sidebar row to the newly
 * selected `[aria-current="page"]` row using WAAPI, leaving zero extra DOM nodes at rest.
 */
export function useSidebarActiveGlide(sidebarRef: RefObject<HTMLElement | null>, activeKey: string): void {
  const prevRef = useRef<{ key: string; rect: RectSnapshot } | null>(null);
  const ghostRef = useRef<{ node: HTMLDivElement; anim: Animation } | null>(null);

  useLayoutEffect(() => {
    const root = sidebarRef.current;
    if (!root) return;
    const bounds = root.getBoundingClientRect();
    const current = root.querySelector<HTMLElement>('[aria-current="page"]');
    const nextRect = current ? measureVisible(current, bounds) : null;
    const prev = prevRef.current;

    if (ghostRef.current) {
      ghostRef.current.anim.cancel();
      ghostRef.current.node.remove();
      ghostRef.current = null;
    }

    if (
      prev &&
      nextRect &&
      current &&
      prev.key !== activeKey &&
      !reducedMotion() &&
      typeof root.animate === "function"
    ) {
      const dx = prev.rect.left - nextRect.left;
      const dy = prev.rect.top - nextRect.top;
      const dist = Math.hypot(dx, dy);
      if (dist > 2 && dist <= MAX_GLIDE_PX) {
        const bg = getComputedStyle(current).backgroundColor;
        const ghost = document.createElement("div");
        ghost.setAttribute("aria-hidden", "true");
        Object.assign(ghost.style, {
          position: "fixed",
          top: `${nextRect.top}px`,
          left: `${nextRect.left}px`,
          width: `${nextRect.width}px`,
          height: `${nextRect.height}px`,
          borderRadius: nextRect.radius,
          backgroundColor: bg && bg !== "rgba(0, 0, 0, 0)" ? bg : "var(--surface-selected)",
          pointerEvents: "none",
          zIndex: "1",
          transformOrigin: "top left",
          willChange: "transform, opacity",
        });
        root.appendChild(ghost);
        const sx = prev.rect.width / nextRect.width;
        const sy = prev.rect.height / nextRect.height;
        const anim = ghost.animate(
          [
            { transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`, opacity: 0.72 },
            { transform: "translate(0px, 0px) scale(1, 1)", opacity: 0 },
          ],
          { duration: GLIDE_MS, easing: GLIDE_EASE, fill: "forwards" },
        );
        anim.finished?.catch(() => {});
        const cleanup = () => {
          if (ghostRef.current?.node === ghost) ghostRef.current = null;
          ghost.remove();
        };
        anim.addEventListener("finish", cleanup, { once: true });
        anim.addEventListener("cancel", cleanup, { once: true });
        ghostRef.current = { node: ghost, anim };
      }
    }

    prevRef.current = nextRect ? { key: activeKey, rect: nextRect } : null;
  }, [sidebarRef, activeKey]);
}
