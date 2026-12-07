import { useCallback, useRef, useSyncExternalStore } from "react";

import type { MediaPaneItem } from "@/components/media-pane/media-item";

import { useOptionalStoreRef } from "@/state/store-ref";
import { closeAppPreview } from "./app-preview";
import { closeSidePanels } from "./page-open";
import { closeRoomPanel } from "./room-panel";
import { SIDEBAR_AND_PANEL_FIT } from "./use-media-query";

/** A file from a message, shown beside the chat. Renderer-only: nothing about it is stored or sent anywhere. */
export interface FilePreview {
  kind: "html" | "markdown" | "text" | "code" | "word" | "sheet" | "pdf" | "table" | "changes" | "image" | "video";
  path: string;
  shownPath?: string;
  name: string;
  message: { threadId: string; messageId: string };
  /** For "changes": the person's file this one is an edit of, in the message that attached it. */
  original?: { path: string; name: string; messageId: string };
  /** For "image" and "video": what the media tab shows, and whether it fills the window now. */
  media?: MediaPaneItem;
  full?: boolean;
  /** For media: false while it has only ever been in full view, so no pane beside the chat is mounted (the chat never
   * reflows behind it). */
  docked?: boolean;
  /** For media: whether it may go beside the chat (a wide window, opened from the conversation, no side chat open). */
  besideOk?: boolean;
  /** What opened it, to take focus back when the person closes the pane. */
  opener: HTMLElement | null;
}

let current: FilePreview | null = null;
const listeners = new Set<() => void>();

function set(next: FilePreview | null): void {
  if (next === current) return;
  current = next;
  for (const listener of listeners) listener();
}

/** The file each conversation the chat left had open beside it, shown again when the person comes back to it. */
const leftOpen = new Map<string, FilePreview>();

/** A file opened in a conversation replaces the one it had kept from before, so closing it leaves that conversation
 * with none. */
export function openFilePreview(preview: FilePreview): void {
  leftOpen.delete(preview.message.threadId);
  set({ ...preview });
}
export const closeFilePreview = (): void => set(null);

/** The chat moved from one conversation to another: keeps the open file for the one it left, and shows the one the
 * other had open when the person left it, if any and if `show`; otherwise that one stays kept for a later return. */
export function moveFilePreview(from: string | undefined, to: string | undefined, show: boolean): void {
  // A full view only (never beside the chat) goes with the moment, not the conversation.
  if (current && from !== undefined && current.docked !== false) leftOpen.set(from, { ...current, opener: null, full: false });
  let kept: FilePreview | null = null;
  if (show && to !== undefined) {
    kept = leftOpen.get(to) ?? null;
    leftOpen.delete(to);
  }
  set(kept);
}

/** Media between beside the chat and full view. Leaving a full view that was never beside the chat mounts the pane now
 * (the caller has made room for it, see dockFilePreview). */
export function setFilePreviewFull(full: boolean): void {
  if (!current?.media) return;
  set({ ...current, full, docked: current.docked !== false || !full });
}

/** Closes the pane and forgets the files every conversation had open. */
export function forgetFilePreviews(): void {
  leftOpen.clear();
  set(null);
}

export function useFilePreview(): FilePreview | null {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => current, () => null);
}

/** Media opens in a full view from the conversation or from the side chat beside it, where it cannot go beside. */
export function opensFullView(opener: HTMLElement | null): boolean {
  return Boolean(opener?.closest("main[data-look='chat'], [data-thread-panel]"));
}

/** A file opens beside the chat only from the conversation itself, never from a panel, and only when the window is
 * wide enough to keep the sidebar, the chat and the pane side by side. */
export function opensBesideChat(opener: HTMLElement | null): boolean {
  if (!opener?.closest("main[data-look='chat']") || opener.closest("aside")) return false;
  return typeof window.matchMedia === "function" && window.matchMedia(SIDEBAR_AND_PANEL_FIT).matches;
}

type Dispatch = Parameters<typeof closeSidePanels>[0];

/** Makes room on the chat's right side (no other panel there) and puts the media beside the chat. */
export function dockFilePreview(dispatch: Dispatch): void {
  closeSidePanels(dispatch);
  closeAppPreview();
  closeRoomPanel();
  setFilePreviewFull(false);
}

/** Shows the file in the pane beside the chat, in place of any other panel on that side, and answers true; false
 * leaves it to the caller's dialog. Media asked for in full view, or where it cannot go beside (a narrow window, the side
 * chat open or the click inside it), opens in a full view over everything and leaves every panel as it was. */
export function useFileBesideChat(): (preview: FilePreview) => boolean {
  const store = useOptionalStoreRef();
  const latest = useRef(store);
  latest.current = store;
  return useCallback((preview: FilePreview) => {
    const app = latest.current;
    if (!app) return false;
    const media = Boolean(preview.media);
    // Until the side chat has tabs, one panel at a time: media opened while it is open goes to full view.
    const besideOk = opensBesideChat(preview.opener) && !(media && app.state().forkPanel);
    if (media && (preview.full || !besideOk)) {
      if (!besideOk && !opensFullView(preview.opener)) return false;
      openFilePreview({ ...preview, full: true, docked: false, besideOk });
      return true;
    }
    if (!besideOk) return false;
    closeSidePanels(app.dispatch);
    closeAppPreview();
    closeRoomPanel();
    openFilePreview(media ? { ...preview, full: false, docked: true, besideOk } : preview);
    return true;
  }, []);
}
