import { useEffect, type RefObject } from "react";

/** `root` takes the focus when the control that had it is taken off the screen: browsers leave it on the page's body
 * (HTML's focus fix-up), out of reach of the keys of the dialog or list the control was in. */
export function useKeepFocus(root: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const box = root.current;
    if (!box) return;
    let held: Element | null = null;
    const onFocusIn = (event: FocusEvent) => { held = event.target instanceof Element ? event.target : null; };
    const onFocusOut = () => {
      const left = held;
      queueMicrotask(() => { if (held === left && left?.isConnected) held = null; });
    };
    const removals = new MutationObserver(() => {
      if (!held || held.isConnected) return;
      held = null;
      if (document.activeElement === document.body) box.focus({ preventScroll: true });
    });
    box.addEventListener("focusin", onFocusIn);
    box.addEventListener("focusout", onFocusOut);
    removals.observe(box, { childList: true, subtree: true });
    return () => {
      box.removeEventListener("focusin", onFocusIn);
      box.removeEventListener("focusout", onFocusOut);
      removals.disconnect();
    };
  }, [root]);
}
