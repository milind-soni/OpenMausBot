import { Settings } from "lucide-react";
import { useStoreDispatch } from "@/state/store-select";
import { useEffect, type CSSProperties } from "react";

import { sayFrameDrawn, useTabsRoom } from "@/lib/chrome-rail";
import { cn } from "@/lib/cn";
import { armEdge, disarmEdge, edgeShown, useEdgePull } from "@/lib/edge-pull";
import { t } from "@/lib/i18n";
import { PHONE_LAYOUT, useMediaQuery } from "@/lib/use-media-query";

import { ChromeRailToggle } from "./ChromeRailToggle";
import { KeepOpen } from "./EdgePull";
import { captionChrome, useDesktopCapabilities, windowFrameable, windowFramed } from "./DesktopCapabilities";
import { FrameBarPinnedPages } from "./FrameBarPinnedPages";
import { NotificationBell } from "./NotificationsPanel";
import { FrameBarShortcuts, useFootInBar, useRailOnTop } from "./RailFoot";
import { UpdateIndicator } from "./UpdateIndicator";
import { WindowPlaceTitle } from "./WindowPlaceTitle";

/** A button in the frame's top bar: small, quiet, the bar's height and no more. */
export const FRAME_BAR_BUTTON = "flex size-7 shrink-0 items-center justify-center rounded-lg text-ink-secondary transition-colors hover:bg-ink/[0.07] hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus";

/** The window frame's top bar (windowFramed), as thin as the traffic lights allow: they sit in it on macOS (main puts
 * them there: electron/window-chrome.mjs), the caption buttons on Windows (WindowCaptionButtons, drawn over its right
 * end). The rail's button follows the traffic lights and the place on screen is named in its middle; in Simple mode the
 * rail's tabs take that room instead (useRailOnTop): one small pill of the places' marks after the traffic lights, which
 * slides to the window's edge in full screen, where macOS shows no lights; no button hides them; an update while one
 * waits (unless `sidebarUpdate`: Simple's sidebar is on screen and shows it), the Notifications bell (when
 * `notifications`: the tray is on here) and the app's settings, close the right end.
 * The whole bar drags the window. It reaches under the window's rail (the page starts --rail-beside in), so its middle
 * is the window's middle. In Simple (the focus layout) its tabs and buttons come in from the window's top edge (EdgePull):
 * in a window the bar stays, holding the traffic lights, and in full screen on macOS it is gone until then, as they are. */
export function WindowFrameBar({ notifications = false, sidebarUpdate = false }: { notifications?: boolean; sidebarUpdate?: boolean }) {
  const { capabilities } = useDesktopCapabilities();
  const dispatch = useStoreDispatch();
  const frameable = windowFrameable(capabilities), framed = windowFramed(capabilities), shortcuts = useFootInBar(), onTop = useRailOnTop();
  const tabsRoom = useTabsRoom(onTop && framed);
  const phone = useMediaQuery(PHONE_LAYOUT, false), pull = useEdgePull();
  const focus = shortcuts && !phone, shown = !focus || edgeShown(pull, "top");
  useEffect(() => { if (frameable) sayFrameDrawn(framed); }, [frameable, framed]);
  // The tabs are the rail's own view over this bar, so main hides them with the bar's other contents.
  useEffect(() => { if (onTop) void window.ogb?.rail?.tuck?.(!shown)?.catch(() => {}); }, [onTop, shown]);
  if (!framed) return null;
  const mac = capabilities.windowChrome === "mac-inset";
  // Opacity alone: a moved tabs room would be measured off the window's top, and main would put the rail back at its edge.
  const fade = cn("transition-opacity duration-200 ease-[cubic-bezier(.2,.8,.2,1)] motion-reduce:transition-none", !shown && "pointer-events-none opacity-0");
  const { dragProps } = captionChrome(capabilities.windowChrome);
  // While its contents are away the whole strip is the push: a drag region tells the page nothing of the cursor, so it
  // drags the window again only once they are back (their gaps drag; the traffic lights are the system's).
  const handle = focus && !shown;
  return (
    <div
      data-window-frame-bar
      {...dragProps}
      {...(handle ? { "data-window-drag": undefined, "data-edge-handle": "top", style: { ...dragProps.style, WebkitAppRegion: "no-drag" } as CSSProperties, onPointerEnter: () => armEdge("top"), onPointerLeave: () => disarmEdge("top") } : null)}
      className={cn("ml-[calc(-1*var(--rail-beside,0px))] grid h-10 shrink-0 grid-cols-[minmax(max-content,1fr)_minmax(0,auto)_minmax(max-content,1fr)] items-center bg-frame transition-[height] duration-200 ease-[cubic-bezier(.2,.8,.2,1)] motion-reduce:transition-none",
        mac && !shown && "[[data-window-fullscreen]_&]:h-0 [[data-window-fullscreen]_&]:overflow-hidden")}
    >
      {/* macOS: the traffic lights span 12-72px of the window, so the first button starts at 80px. */}
      <div data-frame-bar-start className={cn("flex min-w-0 items-center gap-0.5", fade, mac ? "pl-20 [[data-window-fullscreen]_&]:pl-3" : "pl-[calc(var(--rail-beside,0px)+8px)]")}>
        {/* The bar's whole start, up to its middle: the tabs name their places while that is wide enough, and fold to marks when not. */}
        {onTop ? <div ref={tabsRoom} data-frame-tabs-room className="h-10 min-w-[150px] max-w-[720px] flex-1 basis-0 [-webkit-app-region:no-drag]" /> : <ChromeRailToggle bar={FRAME_BAR_BUTTON} />}
        <FrameBarPinnedPages />
      </div>
      {onTop ? <span aria-hidden="true" /> : <WindowPlaceTitle />}
      <div data-frame-bar-end className={cn("flex items-center justify-end gap-1.5", fade, mac ? "pr-3" : "pr-[140px]")}>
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
        {focus && <KeepOpen edge="top" />}
      </div>
    </div>
  );
}
