// One zoom for the app's whole window, whichever server its page comes from. Chromium keeps zoom per host, so the
// local page and a Cloud's page would each keep their own; the factor the person chose is put back on every page the
// window loads instead. Until they choose one, the window keeps Chromium's own zoom, as it did before.
import { pageOf } from "./place-page.mjs";

export const ZOOM_STEPS = Object.freeze([0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2]);
// Only enough to absorb floating-point error: Chromium's own +0.5 level, 1.2 ** 0.5 (about 1.0954), is 0.0046 below 1.1.
const NEAR = 0.001;

export const isZoomStep = (value) => typeof value === "number" && ZOOM_STEPS.includes(value);

/** The next step from `factor` in `direction` (1 in, -1 out); a factor between steps goes to the neighbouring one. */
export function zoomStep(factor, direction) {
  const at = Number.isFinite(factor) ? factor : 1;
  if (direction > 0) return ZOOM_STEPS.find((step) => step > at + NEAR) ?? ZOOM_STEPS.at(-1);
  return ZOOM_STEPS.findLast((step) => step < at - NEAR) ?? ZOOM_STEPS[0];
}

export const zoomPercent = (factor) => Math.round((Number.isFinite(factor) && factor > 0 ? factor : 1) * 100);

/**
 * `prefs()`: desktop-prefs' record, with `zoom()` (null until chosen) and `setZoom(factor)`.
 * `target()`: the app window, or null while there is none.
 * `zoomIn`, `zoomOut` and `reset` take the focused window, as a menu item's click gets it; without one, or with the
 * app window, they zoom the app window.
 */
export function createAppZoom({ prefs, target }) {
  const pageIn = (win) => {
    const page = win && !win.isDestroyed() ? pageOf(win) : null;
    return page && !page.isDestroyed() ? page : null;
  };
  const contents = () => pageIn(target());
  const saved = () => {
    const value = prefs()?.zoom?.();
    return isZoomStep(value) ? value : null;
  };
  const factor = () => saved() ?? (Number(contents()?.getZoomFactor()) || 1);
  const state = () => ({ factor: factor(), percent: zoomPercent(factor()) });
  const choose = (next) => {
    prefs()?.setZoom?.(next);
    contents()?.setZoomFactor(next);
    return state();
  };
  // The menu's keys act on the focused window. Another window (a saved app's own window, say) zooms by itself, as
  // Electron's roles did, and the app window's saved zoom stays as it is.
  const zoom = (focused, next) => {
    if (!focused || focused === target()) return choose(next(factor()));
    const other = pageIn(focused);
    const chosen = next(Number(other?.getZoomFactor()) || 1);
    other?.setZoomFactor(chosen);
    return { factor: chosen, percent: zoomPercent(chosen) };
  };
  return {
    state,
    zoomIn: (focused) => zoom(focused, (at) => zoomStep(at, 1)),
    zoomOut: (focused) => zoom(focused, (at) => zoomStep(at, -1)),
    reset: (focused) => zoom(focused, () => 1),
    /** Puts the chosen zoom back on each page the window loads. */
    attach(win) {
      const page = pageOf(win);
      page.on("did-navigate", () => {
        const chosen = saved();
        if (chosen === null || win.isDestroyed() || page.isDestroyed()) return;
        page.setZoomFactor(chosen);
      });
    },
  };
}
