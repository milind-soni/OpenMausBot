import { useEffect, type ReactNode } from "react";

import { railTabsSupported, sayFrameDrawn, useTabsRoom } from "@/lib/chrome-rail";
import { cn } from "@/lib/cn";

import { captionChrome, DesktopCapabilitiesProvider, useDesktopCapabilities, windowFrameable, windowFramed } from "./DesktopCapabilities";

/** The top bar's height where the places are tabs, as WindowFrameBar draws it: main centres the traffic lights in it. */
const BAR_HEIGHT = 40;

/** The window frame's top bar on a page of this app's that isn't the app itself: waking My Cloud, signing in, pairing,
 * "Can't reach My Cloud". It holds nothing but the room for the places' tabs, where WindowFrameBar leaves it, and says so
 * to main as that bar does, so the tabs and the traffic lights stay where they were when the window comes here. It lies
 * over the page's top edge and drags the window; the room itself is left out of the drag (styles.css), so the tabs
 * take their clicks. Nothing on an older app, which has no tabs, or with the frame turned off. */
function PageFrameBar() {
  const { capabilities } = useDesktopCapabilities();
  const frameable = windowFrameable(capabilities), framed = windowFramed(capabilities);
  const tabsSupported = railTabsSupported(), tabsHere = framed && tabsSupported;
  const tabsRoom = useTabsRoom(tabsHere);
  useEffect(() => { if (frameable && tabsSupported) sayFrameDrawn(framed, BAR_HEIGHT); }, [frameable, framed, tabsSupported]);
  if (!tabsHere) return null;
  const mac = capabilities.windowChrome === "mac-inset";
  const { dragProps } = captionChrome(capabilities.windowChrome);
  return (
    <div data-page-frame-bar {...dragProps} className="fixed left-[var(--rail-beside,0px)] right-0 top-0 z-30 grid h-10 grid-cols-[minmax(max-content,1fr)_minmax(0,auto)_minmax(max-content,1fr)] items-center bg-frame">
      {/* The same start as WindowFrameBar's: after the traffic lights on macOS, and half the bar wide. */}
      <div className={cn("flex min-w-0 items-center", mac ? "pl-20" : "pl-2")}>
        <div ref={tabsRoom} data-frame-tabs-room className="h-10 min-w-28 flex-1" />
      </div>
      <span aria-hidden="true" />
      <span aria-hidden="true" className={mac ? "pr-2" : "pr-[140px]"} />
    </div>
  );
}

/** A page of this app's own under the window frame's top bar (PageFrameBar). In a browser it is the page alone. */
export function PageFrame({ children }: { children: ReactNode }) {
  return <DesktopCapabilitiesProvider><PageFrameBar />{children}</DesktopCapabilitiesProvider>;
}
