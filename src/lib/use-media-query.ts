import { useSyncExternalStore } from "react";

export function useMediaQuery(query: string, fallback = false): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const media = typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(query) : null;
      if (!media) return () => {};
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    },
    () => (typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(query).matches : fallback),
    () => fallback,
  );
}

export const TWO_SIDE_PANELS_FIT = "(min-width: 1536px)";

/** The open sidebar, a chat of at least 440 and any side panel (the widest are up to 460). */
export const SIDEBAR_AND_PANEL_FIT = "(min-width: 1280px)";

/** The open sidebar (280), a chat of at least 440 and a side panel of 320 or less (sidebar-fold.ts). */
export const SIDEBAR_AND_NARROW_PANEL_FIT = "(min-width: 1040px)";

/** The open sidebar (280), a chat of at least 320 and Simple's bot panel (370); narrower, that panel floats over the
 * chat instead of folding the sidebar (sidebar-fold.ts). */
export const SIDEBAR_AND_BOT_PANEL_FIT = "(min-width: 970px)";

/** The open sidebar (280), a bot's conversation list (280), a chat of at least 440 and a side panel of up to 440, the
 * width the panel beside the chat opens at (ForkPanel.tsx). */
export const SIDEBAR_AND_CONVERSATION_LIST_FIT = "(min-width: 1440px)";

/** The same with the places rail beside them, which takes 36 of the window (PlacesRail.tsx). */
export const SIDEBAR_AND_CONVERSATION_LIST_WITH_RAIL_FIT = "(min-width: 1476px)";

/** Tailwind's md breakpoint. */
export const SIDEBAR_INLINE = "(min-width: 768px)";

/** Below Tailwind's md breakpoint: the phone layout, where the sidebar is a full-screen bot list. */
export const PHONE_LAYOUT = "(max-width: 767.98px)";

/** A touch screen, the same test as styles.css's `touch:` variant. */
export const TOUCH_SCREEN = "(hover: none), (pointer: coarse)";
