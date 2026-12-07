import { useCallback } from "react";

import { useFileBesideChat } from "@/lib/file-preview";
import type { MediaPaneItem } from "./media-item";

/** Opens an image or clip from the chat in the pane beside it (or straight into its full view) and answers true; false
 * when it cannot open there (a narrow window, or not in the conversation), leaving the caller's own view to it. */
export function useMediaBesideChat(): (item: MediaPaneItem, opener: HTMLElement | null, full?: boolean) => boolean {
  const beside = useFileBesideChat();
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
