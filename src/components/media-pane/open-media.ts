import { useCallback, useEffect, useLayoutEffect, useState, type RefObject } from "react";

import { useFileBesideChat } from "@/lib/file-preview";
import { SIDEBAR_AND_PANEL_FIT, useMediaQuery } from "@/lib/use-media-query";
import type { MediaPaneItem } from "./media-item";

let preloaded = false;
/** Fetches the pane's code while the chat is idle, so the first click shows the picture, not a spinner. */
function preloadMediaPane(): void {
  if (preloaded) return;
  preloaded = true;
  const load = () => { void import("./MediaPaneContent").catch(() => { preloaded = false; }); };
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

/** Whether a "Show beside" button at `ref` would put the media beside the chat: a wide window and a place in the
 * conversation itself, not inside a panel. (With the side chat open the click still works: it opens the full view.) */
export function useBesideFits(ref: RefObject<HTMLElement | null>): boolean {
  const wide = useMediaQuery(SIDEBAR_AND_PANEL_FIT, false);
  const [inChat, setInChat] = useState(true);
  useLayoutEffect(() => {
    const element = ref.current;
    setInChat(Boolean(element?.closest("main[data-look='chat']") && !element.closest("aside")));
  }, [ref]);
  return wide && inChat;
}
