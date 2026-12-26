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

export function glassPopupFrameStyle(windowChrome?: DesktopCapabilities["windowChrome"]): CSSProperties {
  // SAFETY: React passes custom properties through; CSSProperties just does not list them.
  return { "--glass-popup-top": `${glassPopupTopInset(windowChrome)}px` } as CSSProperties;
}
