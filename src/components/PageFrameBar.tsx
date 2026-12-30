import { useEffect, type ReactNode } from "react";

import { railTabsSupported, sayFrameDrawn, useTabsRoom } from "@/lib/chrome-rail";
import { cn } from "@/lib/cn";
import { usePlaces } from "@/lib/places";

import { captionChrome, DesktopCapabilitiesProvider, useDesktopCapabilities, windowFrameable, windowFramed } from "./DesktopCapabilities";
import { WindowCaptionButtons } from "./WindowCaptionButtons";

/** The top bar's height where the places are tabs, as WindowFrameBar draws it: main centres the traffic lights in it. */
const BAR_HEIGHT = 40;

/** On Linux CSD, a pointer-events-none top drag strip rendered before the page so empty header space drags the window
 * without intercepting clicks or covering interactive controls in the top 60px of standalone pages. */
function PageFrameLinuxDragStrip() {
  const { capabilities } = useDesktopCapabilities();
  const { dragProps, linuxCsd } = captionChrome(capabilities.windowChrome, capabilities.windowControlsLayout);
  if (!linuxCsd) return null;
  return (
    <div
      aria-hidden="true"
      data-linux-csd-drag-bar
      {...dragProps}
      className="pointer-events-none fixed left-[var(--rail-beside,0px)] right-0 top-0 z-0 h-[60px]"
    />
  );
}

/** The window frame's top bar on a page of this app's that isn't the app itself: waking My Cloud, signing in, pairing,
 * "Can't reach My Cloud". On macOS and Windows it holds the room for the places' tabs, where WindowFrameBar leaves it,
 * and says so to main as that bar does. On Linux CSD (which integrates libadwaita controls without an extra 40px
 * WindowFrameBar) it renders only the Linux CSD caption buttons after the page so they stay above any drag region. */
function PageFrameBar() {
  const { capabilities } = useDesktopCapabilities();
  const frameable = windowFrameable(capabilities), framed = windowFramed(capabilities);
  const tabsSupported = railTabsSupported(), tabsHere = framed && tabsSupported;
  const tabsRoom = useTabsRoom(tabsHere);
  // Read on every draw, before the early return: a hook called only while the bar shows would shift the ones after it.
  const places = usePlaces();
  const tabsShown = tabsHere && places.tabs === true;
  useEffect(() => { if (frameable && tabsSupported) sayFrameDrawn(framed, BAR_HEIGHT); }, [frameable, framed, tabsSupported]);
  const { dragProps, linuxCsd } = captionChrome(capabilities.windowChrome, capabilities.windowControlsLayout);
  if (linuxCsd) {
    return (
      <WindowCaptionButtons
        visible={Boolean(window.ogb?.windowControls)}
        variant="linux-csd"
        layout={capabilities.windowControlsLayout}
        icons={capabilities.windowControlsIcons}
      />
    );
  }
  if (!tabsHere) return null;
  const mac = capabilities.windowChrome === "mac-inset";
  return (
    <div
      data-page-frame-bar
      {...dragProps}
      className="fixed left-[var(--rail-beside,0px)] right-0 top-0 z-30 grid h-10 grid-cols-[minmax(max-content,1fr)_minmax(0,auto)_minmax(max-content,1fr)] items-center bg-frame"
    >
      {/* The same start as WindowFrameBar's: after the traffic lights on macOS, and half the bar wide. */}
      <div className={cn("flex min-w-0 items-center", mac ? "pl-20" : "pl-2")}>
        <div ref={tabsRoom} data-frame-tabs-room className={cn("h-10", tabsShown ? "min-w-28 flex-1" : "w-px")} />
      </div>
      <span aria-hidden="true" />
      <span aria-hidden="true" className={mac ? "pr-2" : "pr-[140px]"} />
    </div>
  );
}

/** Windows gives this window no minimize, maximize and close buttons, so a page that stands in for the app draws them too. */
function PageCaptionButtons() {
  const { capabilities } = useDesktopCapabilities();
  if (capabilities.windowChrome !== "win-caption" || !window.ogb?.windowControls) return null;
  return <div className="fixed right-0 top-0 z-40"><WindowCaptionButtons visible /></div>;
}

/** A page of this app's own under the window frame's top bar (PageFrameBar). In a browser it is the page alone.
 * The bar comes after the page on purpose: Electron builds the window's drag region in document order, whatever the
 * z-index, so a page that drags the window (HomeScreen's <main> covers it all) would cover the tabs' room again if it came
 * later, and the tabs would take no clicks. The bar is fixed and on top, so it still paints over the page. */
export function PageFrame({ children }: { children: ReactNode }) {
  return (
    <DesktopCapabilitiesProvider>
      <PageFrameLinuxDragStrip />
      <div data-page-frame-content className="contents">{children}</div>
      <PageFrameBar />
      <PageCaptionButtons />
    </DesktopCapabilitiesProvider>
  );
}
