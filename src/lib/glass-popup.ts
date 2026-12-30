import type { CSSProperties } from "react";
import { desktopCapabilitiesNow } from "@/lib/desktop";

// macOS traffic lights and Windows/Linux CSD caption buttons sit in the top corners; pop-ups must not cover them.
export const GLASS_POPUP_CHROME_TOP = 56;
export const GLASS_POPUP_GUTTER = 24;

export function glassPopupTopInset(windowChrome = desktopCapabilitiesNow().windowChrome): number {
  return windowChrome === "mac-inset" || windowChrome === "win-caption" || windowChrome === "linux-csd"
    ? GLASS_POPUP_CHROME_TOP
    : GLASS_POPUP_GUTTER;
}

/** The height of the bar those buttons and the places' tabs sit in, along the window's top: a pop-up that fills the
 * window starts under it. */
export function windowBarHeight(windowChrome = desktopCapabilitiesNow().windowChrome): number {
  if (windowChrome === "linux-csd") return 60;
  return windowChrome === "mac-inset" || windowChrome === "win-caption" ? 40 : 0;
}

export function glassPopupFrameStyle(windowChrome?: DesktopCapabilities["windowChrome"]): CSSProperties {
  // SAFETY: React passes custom properties through; CSSProperties just does not list them.
  return { "--glass-popup-top": `${glassPopupTopInset(windowChrome)}px` } as CSSProperties;
}
