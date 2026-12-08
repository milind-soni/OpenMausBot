import { Settings } from "lucide-react";
import { useStoreDispatch } from "@/state/store-select";
import { useEffect } from "react";

import { sayFrameDrawn, useTabsRoom } from "@/lib/chrome-rail";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";

import { ChromeRailToggle } from "./ChromeRailToggle";
import { captionChrome, useDesktopCapabilities, windowFrameable, windowFramed } from "./DesktopCapabilities";
import { FrameBarPinnedPages } from "./FrameBarPinnedPages";
import { NotificationBell } from "./NotificationsPanel";
import { FrameBarShortcuts, useFootInBar, useRailOnTop } from "./RailFoot";
import { UpdateIndicator } from "./UpdateIndicator";
import { WindowPlaceTitle } from "./WindowPlaceTitle";

/** A button in the frame's top bar: small, quiet, the bar's height and no more. */
export const FRAME_BAR_BUTTON = "flex size-[22px] shrink-0 items-center justify-center rounded-md text-ink-secondary transition-colors hover:bg-ink/[0.07] hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus";

/** The window frame's top bar (windowFramed), as thin as the traffic lights allow: they sit in it on macOS (main puts
 * them there: electron/window-chrome.mjs), the caption buttons on Windows (WindowCaptionButtons, drawn over its right
 * end). The rail's button follows the traffic lights and the place on screen is named in its middle; in Simple mode the
 * rail's tabs take that room instead (useRailOnTop): one small pill of the places' marks after the traffic lights, which
 * slides to the window's edge in full screen, where macOS shows no lights; no button hides them; an update while one
 * waits (unless `sidebarUpdate`: Simple's sidebar is on screen and shows it), the Notifications bell (when
 * `notifications`: the tray is on here) and the app's settings, close the right end.
 * The whole bar drags the window. It reaches under the window's rail (the page starts --rail-beside in), so its middle
 * is the window's middle. */
export function WindowFrameBar({ notifications = false, sidebarUpdate = false }: { notifications?: boolean; sidebarUpdate?: boolean }) {
  const { capabilities } = useDesktopCapabilities();
  const dispatch = useStoreDispatch();
  const frameable = windowFrameable(capabilities), framed = windowFramed(capabilities), shortcuts = useFootInBar(), onTop = useRailOnTop();
  const tabsRoom = useTabsRoom(onTop && framed);
  useEffect(() => { if (frameable) sayFrameDrawn(framed); }, [frameable, framed]);
  if (!framed) return null;
  const mac = capabilities.windowChrome === "mac-inset";
  const { dragProps } = captionChrome(capabilities.windowChrome);
  return (
    <div
      data-window-frame-bar
      {...dragProps}
      className="ml-[calc(-1*var(--rail-beside,0px))] grid h-7 shrink-0 grid-cols-[minmax(max-content,1fr)_minmax(0,auto)_minmax(max-content,1fr)] items-center bg-frame"
    >
      {/* macOS: the traffic lights span 12-72px of the window, so the first button starts at 80px. */}
      <div data-frame-bar-start className={cn("flex min-w-0 items-center gap-0.5", mac ? "pl-20 [[data-window-fullscreen]_&]:pl-3" : "pl-[calc(var(--rail-beside,0px)+8px)]")}>
        {/* The bar's whole start, up to its middle: the tabs name their places while that is wide enough, and fold to marks when not. */}
        {onTop ? <div ref={tabsRoom} data-frame-tabs-room className="h-7 min-w-[150px] max-w-[720px] flex-1 basis-0 [-webkit-app-region:no-drag]" /> : !onTop && <ChromeRailToggle bar={FRAME_BAR_BUTTON} />}
        <FrameBarPinnedPages />
      </div>
      {onTop ? <span aria-hidden="true" /> : <WindowPlaceTitle />}
      <div data-frame-bar-end className={cn("flex items-center justify-end gap-0.5", mac ? "pr-2" : "pr-[140px]")}>
        {!sidebarUpdate && <UpdateIndicator bar={FRAME_BAR_BUTTON} />}
        {notifications && <NotificationBell bar={FRAME_BAR_BUTTON} />}
        {shortcuts && <FrameBarShortcuts bar={FRAME_BAR_BUTTON} />}
        <button
          type="button"
          data-frame-settings
          aria-label={t("sidebar.menu.settings")}
          title={t("sidebar.menu.settings")}
          onClick={() => dispatch({ type: "toggleAppSettings", open: true })}
          className={FRAME_BAR_BUTTON}
        >
          <Settings size={15} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
