import { useCallback, useEffect, useLayoutEffect, useState, type RefObject } from "react";

import { useFileBesideChat, useMediaDockable } from "@/lib/file-preview";
import type { MediaPaneItem } from "./media-item";

type MediaPane = typeof import("./MediaPaneContent").MediaPaneContent;
let pane: MediaPane | undefined;
let paneLoading: Promise<MediaPane> | undefined;
/** The media tab's code, fetched once; a failed fetch is tried again on the next ask (never cached as failed). */
/** Where the tab's code comes from; a test swaps it to stand in for a failed download. */
export const paneSource = { load: () => import("./MediaPaneContent") };
export function loadMediaPane(): Promise<MediaPane> {
  return paneLoading ??= paneSource.load().then(
    (module) => (pane = module.MediaPaneContent),
    (error: unknown) => { paneLoading = undefined; throw error; },
  );
}
/** The tab's code when it is already here, so an open mounts it at once. */
export const loadedMediaPane = (): MediaPane | undefined => pane;

let preloaded = false;
/** Fetches the pane's code while the chat is idle, so the first click shows the picture, not a spinner. */
function preloadMediaPane(): void {
  if (preloaded) return;
  preloaded = true;
  const load = () => { void loadMediaPane().catch(() => { preloaded = false; }); };
  if (typeof requestIdleCallback === "function") requestIdleCallback(load, { timeout: 2000 });
  else setTimeout(load, 200);
}

/** Opens an image or clip from the chat in the pane beside it (or straight into its full view) and answers true; false
 * when it cannot open there (not in the conversation or its side chat), leaving the caller's own view to it. A narrow
 * window or an open side chat get the full view instead of the pane. */
export function useMediaBesideChat(): (item: MediaPaneItem, opener: HTMLElement | null, full?: boolean) => boolean {
  const beside = useFileBesideChat();
  useEffect(preloadMediaPane, []);
  return useCallback((item, opener, full = false) => beside({
    kind: item.kind,
    path: item.kind === "image" ? item.image.src : item.file.path,
    shownPath: item.kind === "video" ? item.file.shownPath : undefined,
    name: item.kind === "image" ? item.image.name : item.file.name,
    // A picture with no message (a draft's, a card's) still opens; it just is not kept per conversation.
    message: item.message ?? { threadId: "", messageId: "" },
    media: item,
    full,
    opener,
  }), [beside]);
}

/** Whether a "Show beside" button at `ref` would put the media beside the chat: the same live answer the pane uses to
 * stay docked (a wide enough window with no side chat holding that side) and a place in the conversation itself. */
export function useBesideFits(ref: RefObject<HTMLElement | null>): boolean {
  const wide = useMediaDockable();
  const [inChat, setInChat] = useState(true);
  useLayoutEffect(() => {
    const element = ref.current;
    setInChat(Boolean(element?.closest("main[data-look='chat']") && !element.closest("aside")));
  }, [ref]);
  return wide && inChat;
}
