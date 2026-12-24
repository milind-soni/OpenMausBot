import { useEffect, useRef } from "react";
import { setSidebarFolderCollapsed } from "@/lib/sidebar-preferences";
import type { AppState } from "@/state/store";

let handledReveal = 0;

/** Opens the folder holding the current chat when the person moves to that chat or jumps to it (a notification,
 * an Inbox item, a #thread link), but not when the list only mounts again, so a folder they collapsed stays so. */
export function useOpenCurrentFolder(botId: string, currentThreadId: string | null, folderId: string | undefined, reveal: AppState["revealThread"], preserveFolder = false): void {
  const shown = useRef({ threadId: currentThreadId, folderId });
  useEffect(() => {
    const switched = shown.current.threadId !== currentThreadId;
    const revealMove = switched ? !preserveFolder : shown.current.folderId !== folderId;
    shown.current = { threadId: currentThreadId, folderId };
    const jumped = reveal !== null && reveal.threadId === currentThreadId && reveal.nonce > handledReveal;
    if (jumped) handledReveal = reveal.nonce;
    if (currentThreadId && folderId && (revealMove || jumped)) setSidebarFolderCollapsed(botId, folderId, false);
  }, [botId, currentThreadId, folderId, reveal, preserveFolder]);
}

export function forgetHandledRevealForTests(): void {
  handledReveal = 0;
}
