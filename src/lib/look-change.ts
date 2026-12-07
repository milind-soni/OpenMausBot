let release = 0;

/** Holds every CSS transition still while the page changes skin or theme, so the new look lands in one frame instead of
 * each control easing to its new colours on its own. Transitions come back once that frame has been drawn. */
export function landLookAtOnce(): void {
  if (typeof document === "undefined" || typeof requestAnimationFrame !== "function") return;
  const root = document.documentElement;
  root.dataset.lookChanging = "";
  cancelAnimationFrame(release);
  release = requestAnimationFrame(() => {
    release = requestAnimationFrame(() => {
      delete root.dataset.lookChanging;
    });
  });
}
