import { useCallback, useEffect, useLayoutEffect, useState, type RefObject } from "react";

import { useFileBesideChat, useMediaDockable } from "@/lib/file-preview";
import type { MediaPaneItem } from "./media-item";

type MediaPane = typeof import("./MediaPaneContent").MediaPaneContent;
let pane: MediaPane | undefined;
let paneLoading: Promise<MediaPane> | undefined;
/** A test swaps it to stand in for a failed download. */
export const paneSource = { load: () => import("./MediaPaneContent") };
/** Fetched once; a failed fetch is tried again on the next ask. */
export function loadMediaPane(): Promise<MediaPane> {
  return paneLoading ??= paneSource.load().then(
    (module) => (pane = module.MediaPaneContent),
    (error: unknown) => { paneLoading = undefined; throw error; },
  );
}
export const loadedMediaPane = (): MediaPane | undefined => pane;

let preloaded = false;
function preloadMediaPane(): void {
  if (preloaded) return;
  preloaded = true;
  const load = () => { void loadMediaPane().catch(() => { preloaded = false; }); };
  if (typeof requestIdleCallback === "function") requestIdleCallback(load, { timeout: 2000 });
  else setTimeout(load, 200);
}

/** Opens an image or clip beside the chat (or in full view where it cannot go beside) and answers true; false leaves it
 * to the caller's own view. */
export function useMediaBesideChat(): (item: MediaPaneItem, opener: HTMLElement | null, full?: boolean) => boolean {
  const beside = useFileBesideChat();
  useEffect(preloadMediaPane, []);
  return useCallback((item, opener, full = false) => beside({
    kind: item.kind,
    path: item.kind === "image" ? item.image.src : item.file.path,
    shownPath: item.kind === "video" ? item.file.shownPath : undefined,
    name: item.kind === "image" ? item.image.name : item.file.name,
    message: item.message ?? { threadId: "", messageId: "" },
    media: item,
    full,
    opener,
  }), [beside]);
}

/** Whether a "Show beside" button at `ref` would put the media beside the chat. */
export function useBesideFits(ref: RefObject<HTMLElement | null>): boolean {
  const wide = useMediaDockable();
  const [inChat, setInChat] = useState(true);
  useLayoutEffect(() => {
    const element = ref.current;
    setInChat(Boolean(element?.closest("main[data-look='chat']") && !element.closest("aside")));
  }, [ref]);
  return wide && inChat;
}
