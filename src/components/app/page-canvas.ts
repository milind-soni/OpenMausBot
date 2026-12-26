import { useCallback, useEffect, useState, type MutableRefObject } from "react";

import type { AppDocument } from "../../../shared/app";
import { canvasMessage, readCanvasState, type CanvasState, type CanvasZoom } from "../../../shared/app-frame/canvas";
import type { AppFrameHandle } from "./AppFrame";

/** Lays an open page's artboards out on a canvas; `state` is null for a page that has none. */
export function usePageCanvas(handle: MutableRefObject<AppFrameHandle | null>, doc: AppDocument): { state: CanvasState | null; zoom(to: CanvasZoom): void } {
  const [state, setState] = useState<CanvasState | null>(null);
  const page = !doc.tool;
  useEffect(() => {
    setState(null);
    const iframe = handle.current?.iframe;
    if (!page || !iframe) return;
    const ask = () => iframe.contentWindow?.postMessage(canvasMessage(), "*");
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
  }, [handle, doc, page]);
  const zoom = useCallback((to: CanvasZoom) => handle.current?.iframe?.contentWindow?.postMessage(canvasMessage(to), "*"), [handle]);
  return { state, zoom };
}
