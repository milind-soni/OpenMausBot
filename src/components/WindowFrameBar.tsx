import { Settings } from "lucide-react";
import { useStoreDispatch } from "@/state/store-select";
import { useEffect } from "react";

import { railTabsSupported, sayFrameDrawn, useTabsRoom } from "@/lib/chrome-rail";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { usePlaces } from "@/lib/places";

import { ChromeRailToggle } from "./ChromeRailToggle";
import { captionChrome, useDesktopCapabilities, windowFrameable, windowFramed } from "./DesktopCapabilities";
import { FrameBarPinnedPages } from "./FrameBarPinnedPages";
import { NotificationBell } from "./NotificationsPanel";
import { UpdateIndicator } from "./UpdateIndicator";
import { ViewHistoryButtons } from "./ViewHistoryButtons";
import { WindowPlaceTitle } from "./WindowPlaceTitle";

/** A button in the frame's top bar: small, quiet, the bar's height and no more. */
export const FRAME_BAR_BUTTON = "flex size-[22px] shrink-0 items-center justify-center rounded-md text-ink-secondary transition-colors hover:bg-ink/[0.07] hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus";

/** The bar's height, which main centres the traffic lights in (electron/window-chrome.mjs): an older app, which has no
 * tabs, keeps them where its 28px bar had them. */
const barHeight = (tabs: boolean) => (tabs ? 40 : 28);

/** The window frame's top bar (windowFramed): the traffic lights sit in it on macOS (main puts them there), the caption
 * buttons on Windows (WindowCaptionButtons, drawn over its right end). After them, the room for the places' tabs, which
 * the window's rail draws there (electron/chrome-rail.mjs) while there are two places or more; the place on screen is
 * named in its middle otherwise. On an older app, which has no tabs, the rail's button follows the traffic lights
 * instead, unless `railInSidebar`: Simple's sidebar is on screen with its corner, which holds it. Back and Forward, an
 * update while one waits (unless `sidebarUpdate`: Simple's sidebar is on screen and shows it), the Notifications bell (when
 * `notifications`: the tray is on here) and the app's settings close the right end.
 * The whole bar drags the window. It reaches under the window's rail (the page starts --rail-beside in), so its middle
 * is the window's middle. */
export function WindowFrameBar({ notifications = false, sidebarUpdate = false, railInSidebar = false }: { notifications?: boolean; sidebarUpdate?: boolean; railInSidebar?: boolean }) {
  const { capabilities } = useDesktopCapabilities();
  const dispatch = useStoreDispatch();
  const frameable = windowFrameable(capabilities), framed = windowFramed(capabilities);
  const tabsSupported = railTabsSupported(), tabsHere = framed && tabsSupported;
  const tabsRoom = useTabsRoom(tabsHere);
  // Read on every draw: the frame goes off after the first draw when main says the person turned it off, and a hook
  // called only while it is on would shift the ones after it.
  const places = usePlaces();
  const tabsShown = tabsHere && places.tabs === true;
  useEffect(() => { if (frameable) sayFrameDrawn(framed, barHeight(tabsSupported)); }, [frameable, framed, tabsSupported]);
  if (!framed) return null;
  const mac = capabilities.windowChrome === "mac-inset";
  const { dragProps } = captionChrome(capabilities.windowChrome);
  return (
    <div
      data-window-frame-bar
      {...dragProps}
      className={cn("ml-[calc(-1*var(--rail-beside,0px))] grid shrink-0 grid-cols-[minmax(max-content,1fr)_minmax(0,auto)_minmax(max-content,1fr)] items-center bg-frame", tabsSupported ? "h-10" : "h-7")}
    >
      {/* macOS: the traffic lights span 12-72px of the window, so the first button starts at 80px. */}
      <div data-frame-bar-start className={cn("flex min-w-0 items-center gap-0.5", mac ? "pl-20" : "pl-[calc(var(--rail-beside,0px)+8px)]")}>
        {tabsHere ? <div ref={tabsRoom} data-frame-tabs-room className={cn("h-10", tabsShown ? "min-w-28 flex-1" : "w-px")} />
          : !railInSidebar && <ChromeRailToggle bar={FRAME_BAR_BUTTON} />}
        <FrameBarPinnedPages />
      </div>
      {tabsShown ? <span aria-hidden="true" /> : <WindowPlaceTitle />}
      <div data-frame-bar-end className={cn("flex items-center justify-end gap-0.5", mac ? "pr-2" : "pr-[140px]")}>
        <ViewHistoryButtons button={FRAME_BAR_BUTTON} iconSize={15} />
        {!sidebarUpdate && <UpdateIndicator bar={FRAME_BAR_BUTTON} />}
        {notifications && <NotificationBell bar={FRAME_BAR_BUTTON} />}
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
