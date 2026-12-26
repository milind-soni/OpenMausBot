import { createContext, useContext, useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { cacheDesktopCapabilities, initialDesktopCapabilities, loadDesktopCapabilities } from "@/lib/desktop";

type DesktopState = {
  capabilities: DesktopCapabilities;
  ready: boolean;
};

const DesktopContext = createContext<DesktopState>({
  capabilities: initialDesktopCapabilities(),
  ready: typeof window === "undefined" || !window.ogb,
});

export function DesktopCapabilitiesProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<DesktopState>(() => ({
    capabilities: initialDesktopCapabilities(),
    ready: typeof window === "undefined" || !window.ogb,
  }));

  useEffect(() => {
    let alive = true;
    let eventRevision = 0;
    const unsubscribe = window.ogb?.onCapabilitiesChanged?.((capabilities) => {
      eventRevision += 1;
      if (alive) setState({ capabilities: cacheDesktopCapabilities(capabilities), ready: true });
    });
    const initialRevision = eventRevision;
    void loadDesktopCapabilities().then((capabilities) => {
      if (alive && eventRevision === initialRevision) {
        setState({ capabilities, ready: true });
      }
    });
    return () => {
      alive = false;
      unsubscribe?.();
    };
  }, []);

  return <DesktopContext.Provider value={state}>{children}</DesktopContext.Provider>;
}

export function useDesktopCapabilities(): DesktopState {
  return useContext(DesktopContext);
}

/**
 * Electron zooms or minimizes on a double-click in a hiddenInset window's drag region, so no handler is needed.
 * styles.css opts the controls inside a drag region back out.
 */
export function useCaptionChrome() {
  const { capabilities } = useDesktopCapabilities();
  return captionChrome(capabilities.windowChrome, capabilities.windowControlsLayout);
}

// SAFETY: Electron's -webkit-app-region is not in React's CSSProperties type; the renderer accepts it as an inline
// style.
const DRAG_STYLE = { WebkitAppRegion: "drag" } as CSSProperties;
const NO_DRAG_STYLE = { WebkitAppRegion: "no-drag" } as CSSProperties;

export type WindowDragProps = {
  "data-window-drag"?: "";
  style?: CSSProperties;
};

export const LINUX_CSD_HEADER_HEIGHT = 60;

const VALID_WINDOW_BUTTONS = new Set<WindowControlButton>(["minimize", "maximize", "close"]);
export const DEFAULT_LINUX_BUTTON_LAYOUT: WindowControlsLayout = Object.freeze({
  left: Object.freeze([] as const),
  right: Object.freeze(["minimize", "maximize", "close"] as const),
});
const EMPTY_BUTTON_LAYOUT: WindowControlsLayout = Object.freeze({ left: Object.freeze([] as const), right: Object.freeze([] as const) });

const WINDOWS_CAPTION_WIDTH = 140;
const MAC_TRAFFIC_LIGHT_WIDTH = 80;
const LINUX_CAPTION_BUTTON = 34;
const LINUX_CAPTION_GAP = 3;
const LINUX_CAPTION_EDGE = 12;
const LINUX_CAPTION_CLEAR = 8;

export function resolveWindowControlsLayout(
  windowChrome: DesktopCapabilities["windowChrome"] | undefined,
  layout?: Partial<WindowControlsLayout> | null,
): WindowControlsLayout {
  if (windowChrome !== "linux-csd") return EMPTY_BUTTON_LAYOUT;
  if (!layout || (!Array.isArray(layout.left) && !Array.isArray(layout.right))) {
    return DEFAULT_LINUX_BUTTON_LAYOUT;
  }
  const seen = new Set<WindowControlButton>();
  const pick = (side: readonly WindowControlButton[] | undefined) => (Array.isArray(side)
    ? side.filter((button): button is WindowControlButton => {
      if (!VALID_WINDOW_BUTTONS.has(button) || seen.has(button)) return false;
      seen.add(button);
      return true;
    })
    : []);
  const left = pick(layout.left);
  const right = pick(layout.right);
  return { left, right };
}

export function linuxCaptionSideWidth(count: number): number {
  if (!(count > 0)) return 0;
  return LINUX_CAPTION_EDGE + count * LINUX_CAPTION_BUTTON + (count - 1) * LINUX_CAPTION_GAP + LINUX_CAPTION_CLEAR;
}

export function captionInsets(
  windowChrome: DesktopCapabilities["windowChrome"] | undefined,
  layout?: Partial<WindowControlsLayout> | null,
): { left: number; right: number } {
  if (windowChrome === "mac-inset") return { left: MAC_TRAFFIC_LIGHT_WIDTH, right: 0 };
  if (windowChrome === "win-caption") return { left: 0, right: WINDOWS_CAPTION_WIDTH };
  if (windowChrome === "linux-csd") {
    const resolved = resolveWindowControlsLayout(windowChrome, layout);
    return { left: linuxCaptionSideWidth(resolved.left.length), right: linuxCaptionSideWidth(resolved.right.length) };
  }
  return { left: 0, right: 0 };
}

/** A window whose page draws a dedicated top frame bar (WindowFrameBar): macOS and Windows. Linux CSD integrates its
 * window controls directly into the app's own top headerbar without adding an extra frame bar. */
export function windowFrameable(capabilities: Pick<DesktopCapabilities, "windowChrome"> | undefined): boolean {
  return capabilities?.windowChrome === "mac-inset"
    || capabilities?.windowChrome === "win-caption";
}

/** A window that draws its own frame: the top bar holding the traffic lights or the Windows caption buttons
 * (WindowFrameBar) and the rail of places in the frame's colour, and the app, its sidebar and the chat or page, in a
 * rounded card beside them. Nothing under the bar makes room for the window's buttons. Off once the person turned the frame off. */
export function windowFramed(capabilities: Pick<DesktopCapabilities, "windowChrome" | "windowFrame"> | undefined): boolean {
  return windowFrameable(capabilities) && capabilities?.windowFrame !== false;
}

/** A window with no title bar of its own: the page's headers drag it, framed or not. */
export function captionChrome(
  windowChrome: DesktopCapabilities["windowChrome"] | undefined,
  windowControlsLayout?: Partial<WindowControlsLayout> | null,
) {
  const windowsCaption = windowChrome === "win-caption";
  const linuxCsd = windowChrome === "linux-csd";
  const draggable = windowsCaption || linuxCsd || windowChrome === "mac-inset";
  const insets = captionInsets(windowChrome, windowControlsLayout);
  const dragProps: WindowDragProps = draggable
    ? { "data-window-drag": "", style: DRAG_STYLE }
    : {};
  return {
    windowsCaption,
    linuxCsd,
    draggable,
    captionLeft: insets.left,
    captionRight: insets.right,
    dragProps,
    dragStyle: draggable ? DRAG_STYLE : undefined,
    noDragStyle: draggable ? NO_DRAG_STYLE : undefined,
  };
}

export function WindowDragStrip() {
  const { dragProps, linuxCsd } = useCaptionChrome();
  if (!dragProps.style) return null;
  return <div aria-hidden data-window-drag-strip {...dragProps} className={linuxCsd ? "pointer-events-none absolute inset-x-0 top-0 h-[60px]" : "pointer-events-none absolute inset-x-0 top-0 h-[52px]"} />;
}
