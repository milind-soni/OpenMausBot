import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";

import { t } from "@/lib/i18n";
import type { AppDocument } from "../../../shared/app";
import { canvasMessage, readCanvasAsk, readCanvasState, type CanvasAsk, type CanvasPlay, type CanvasRequest, type CanvasState, type CanvasZoom } from "../../../shared/app-frame/canvas";
import type { AppFrameHandle } from "./AppFrame";

export interface PageCanvas {
  state: CanvasState | null;
  zoom(to: CanvasZoom): void;
  turnTo(page: number): void;
  play(to: CanvasPlay): void;
}

/** Lays a page's artboards out on a canvas; `state` is null for a page that has none. `still`: as a picture, for a card.
 * `play`: one artboard at a time, from this one. */
export function usePageCanvas(handle: MutableRefObject<AppFrameHandle | null>, doc: AppDocument | undefined, options: { still?: boolean; play?: number; /** Someone is drawing here: no buttons of its own, and it opens where this view was. */ from?: CanvasState | null; onAsk?(ask: CanvasAsk): void } = {}): PageCanvas {
  const { still = false, play } = options;
  const from = useRef(options.from);
  const [heard, setHeard] = useState<{ doc: AppDocument; state: CanvasState } | null>(null);
  const onAsk = useRef(options.onAsk);
  onAsk.current = options.onAsk;
  // The next version of the same page opens where the person was in this one.
  const place = useRef<{ messageId: string; view: CanvasState["view"]; page: number } | null>(null);
  const page = Boolean(doc && !doc.tool);
  useEffect(() => {
    const iframe = handle.current?.iframe;
    if (!page || !doc || !iframe) return;
    const ask = () => {
      const was = place.current?.messageId === doc.messageId ? place.current : from.current ?? null;
      const request: CanvasRequest = still ? { still } : {
        ...(from.current !== undefined ? {} : play === undefined ? { labels: { play: t("design.playFrom"), closer: t("design.closer"), export: t("design.export") } } : { play: { board: play } }),
        ...(was?.view ? { view: was.view } : {}), ...(was?.page ? { page: was.page } : {}),
      };
      iframe.contentWindow?.postMessage(canvasMessage(request), "*");
    };
    const onMessage = (event: MessageEvent) => {
      const asked = readCanvasAsk(event, iframe.contentWindow);
      if (asked) return onAsk.current?.(asked);
      const state = readCanvasState(event, iframe.contentWindow);
      if (!state) return;
      if (state.artboards && play === undefined) place.current = { messageId: doc.messageId, view: state.view, page: state.page };
      setHeard(state.artboards ? { doc, state } : null);
    };
    window.addEventListener("message", onMessage);
    iframe.addEventListener("load", ask);
    ask();
    return () => {
      window.removeEventListener("message", onMessage);
      iframe.removeEventListener("load", ask);
    };
  }, [handle, doc, page, still, play]);
  const say = useCallback((request: CanvasRequest) => handle.current?.iframe?.contentWindow?.postMessage(canvasMessage(request), "*"), [handle]);
  const state = heard && heard.doc === doc ? heard.state : null;
  return useMemo(() => ({ state, zoom: (zoom) => say({ zoom }), turnTo: (to) => say({ page: to }), play: (to) => say({ play: to }) }), [state, say]);
}
