import { useEffect, useState } from "react";
import type { AppZoomState } from "../../electron/app-zoom.mjs";

export type AppZoomCommand = "zoomIn" | "zoomOut" | "reset";
type AppZoomBridge = NonNullable<NonNullable<Window["ogb"]>["appZoom"]>;

const bridge = (): AppZoomBridge | undefined => (typeof window === "undefined" ? undefined : window.ogb?.appZoom);

/** The window's zoom while the desktop app offers it, null in a browser or an older app. */
export function useAppZoom(): AppZoomState | null {
  const [state, setState] = useState<AppZoomState | null>(null);
  useEffect(() => {
    const zoom = bridge();
    if (!zoom) return;
    let alive = true;
    void zoom.state().then((next) => { if (alive) setState(next); }).catch(() => {});
    const off = zoom.onChange((next) => { if (alive) setState(next); });
    return () => { alive = false; off(); };
  }, []);
  return state;
}

export function runAppZoom(command: AppZoomCommand): Promise<AppZoomState | null> {
  const zoom = bridge();
  return zoom ? zoom[command]().catch(() => null) : Promise.resolve(null);
}
