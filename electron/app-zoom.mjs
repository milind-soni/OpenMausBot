// One zoom for the app's whole window, whichever server its page comes from. Chromium keeps zoom per host, so the
// local page and a Cloud's page would each keep their own; the factor the person chose is put back on every page the
// window loads instead. Until they choose one, the window keeps Chromium's own zoom, as it did before.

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
 */
export function createAppZoom({ prefs, target }) {
  const contents = () => {
    const win = target();
    return win && !win.isDestroyed() && !win.webContents.isDestroyed() ? win.webContents : null;
  };
  const saved = () => {
    const value = prefs()?.zoom?.();
    return isZoomStep(value) ? value : null;
  };
  const factor = () => saved() ?? (Number(contents()?.getZoomFactor()) || 1);
  const state = () => ({ factor: factor(), percent: zoomPercent(factor()) });
  const changed = () => {
    const next = state();
    try { contents()?.send("app-zoom:changed", next); } catch {}
    return next;
  };
  const choose = (next) => {
    prefs()?.setZoom?.(next);
    contents()?.setZoomFactor(next);
    return changed();
  };
  return {
    state,
    zoomIn: () => choose(zoomStep(factor(), 1)),
    zoomOut: () => choose(zoomStep(factor(), -1)),
    reset: () => choose(1),
    /** Puts the chosen zoom back on each page the window loads. */
    attach(win) {
      win.webContents.on("did-navigate", () => {
        const chosen = saved();
        if (chosen === null || win.isDestroyed()) return;
        win.webContents.setZoomFactor(chosen);
        changed();
      });
    },
  };
}

/** `allowed(event)`: the sender is a page of the app's window. */
export function registerAppZoom({ ipcMain, zoom, allowed }) {
  const handle = (channel, run) => ipcMain.handle(channel, (event) => {
    if (!allowed(event)) throw new Error(`${channel} is only available in this app's window`);
    return run();
  });
  handle("app-zoom:state", zoom.state);
  handle("app-zoom:in", zoom.zoomIn);
  handle("app-zoom:out", zoom.zoomOut);
  handle("app-zoom:reset", zoom.reset);
}
