import type { CSSProperties } from "react";
import { initialDesktopCapabilities } from "@/lib/desktop";

// macOS traffic lights and Windows caption buttons sit in the top corners; pop-ups must not cover them.
export const GLASS_POPUP_CHROME_TOP = 56;
export const GLASS_POPUP_GUTTER = 24;

export function glassPopupTopInset(windowChrome = initialDesktopCapabilities().windowChrome): number {
  return windowChrome === "mac-inset" || windowChrome === "win-caption" ? GLASS_POPUP_CHROME_TOP : GLASS_POPUP_GUTTER;
}

/** The height of the bar those buttons and the places' tabs sit in, along the window's top: a pop-up that fills the
 * window starts under it. */
export function windowBarHeight(): number {
  return initialDesktopCapabilities().windowChrome === "native" ? 0 : 40;
}

export function glassPopupFrameStyle(): CSSProperties {
  // SAFETY: React passes custom properties through; CSSProperties just does not list them.
  return { "--glass-popup-top": `${glassPopupTopInset()}px` } as CSSProperties;
}
