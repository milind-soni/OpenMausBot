type Box = { getBoundingClientRect(): { top: number } };

function topIn(scroller: Box & { scrollTop: number }, target: Box): number {
  return target.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
}

/** Moves `scroller` alone so `target` sits at its top or centre. Element.scrollIntoView would also scroll every
 * overflow-hidden ancestor, sliding a dialog's frame and its header out of view. */
export function scrollWithin(
  scroller: Box & { scrollTop: number; clientHeight: number },
  target: Box & { offsetHeight?: number },
  block: "start" | "center" = "start",
  margin = 0,
): void {
  const top = topIn(scroller, target);
  scroller.scrollTop = Math.max(0, block === "center" ? top - (scroller.clientHeight - (target.offsetHeight ?? 0)) / 2 : top - margin);
}

export function scrollParent(element: Element): HTMLElement | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY;
    if ((overflow === "auto" || overflow === "scroll") && node.scrollHeight > node.clientHeight) return node;
  }
  return null;
}

/** Centres `target` in its nearest scrolling ancestor only, within that scroller's scroll-padding (the docked
 * composer's room), so the page and the app's frames stay where they are. False when it is as near as it gets and
 * nothing moves. */
export function scrollToCenter(target: HTMLElement, behavior: ScrollBehavior): boolean {
  const scroller = scrollParent(target);
  if (!scroller) return false;
  const style = getComputedStyle(scroller);
  const padTop = parseFloat(style.scrollPaddingTop) || 0;
  const visible = scroller.clientHeight - padTop - (parseFloat(style.scrollPaddingBottom) || 0);
  const centred = topIn(scroller, target) - padTop - (visible - target.offsetHeight) / 2;
  const top = Math.max(0, Math.min(centred, scroller.scrollHeight - scroller.clientHeight));
  if (Math.abs(top - scroller.scrollTop) < 1) return false;
  scroller.scrollTo({ top, behavior });
  return true;
}
