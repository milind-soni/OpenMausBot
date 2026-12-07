import type { Tab } from "../tabs.ts";

/**
 * A window is sized in whole screen points, so on a screen at a fractional scale (Windows at 150%) its page can miss the
 * panel by part of a pixel, and every frame is then resampled to fit it, which blurs all of its text.
 */
export async function missesPanel(tab: Tab | null, fitted: { width: number; height: number } | null, size: { width: number; height: number }): Promise<boolean> {
  if (!tab || !fitted) return false;
  if (fitted.width !== size.width || fitted.height !== size.height) return true;
  if (Number.isInteger(await tab.page.devicePixelRatio().catch(() => 1))) return false;
  const metrics = await tab.page.session.send<{ cssVisualViewport: { clientWidth: number; clientHeight: number } }>("Page.getLayoutMetrics").catch(() => null);
  const view = metrics?.cssVisualViewport;
  return view !== undefined && (Math.abs(view.clientWidth - size.width) > 0.01 || Math.abs(view.clientHeight - size.height) > 0.01);
}
