import { useCallback, useEffect, useState, type MutableRefObject } from "react";

import type { AppDocument } from "../../../shared/app";
import { canvasMessage, readCanvasState, type CanvasState, type CanvasZoom } from "../../../shared/app-frame/canvas";
import type { AppFrameHandle } from "./AppFrame";

/** Lays a page's artboards out on a canvas; `state` is null for a page that has none. `still`: as a picture, for a card. */
export function usePageCanvas(handle: MutableRefObject<AppFrameHandle | null>, doc: AppDocument | undefined, still = false): { state: CanvasState | null; zoom(to: CanvasZoom): void } {
  const [state, setState] = useState<CanvasState | null>(null);
  const page = Boolean(doc && !doc.tool);
  useEffect(() => {
    setState(null);
    const iframe = handle.current?.iframe;
    if (!page || !iframe) return;
    const ask = () => iframe.contentWindow?.postMessage(canvasMessage(still ? { still } : {}), "*");
    const onMessage = (event: MessageEvent) => {
      const heard = readCanvasState(event, iframe.contentWindow);
      if (heard) setState(heard.artboards ? heard : null);
    };
    window.addEventListener("message", onMessage);
    iframe.addEventListener("load", ask);
    ask();
    return () => {
      window.removeEventListener("message", onMessage);
      iframe.removeEventListener("load", ask);
    };
  }, [handle, doc, page, still]);
  const zoom = useCallback((to: CanvasZoom) => handle.current?.iframe?.contentWindow?.postMessage(canvasMessage({ zoom: to }), "*"), [handle]);
  return { state, zoom };
}
