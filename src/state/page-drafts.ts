// The page each chat's bot is writing right now, put together from its live frames (page.draft). Held per thread outside
// the app reducer, so a frame draws only the page it belongs to.
import { useSyncExternalStore } from "react";

import type { RuntimeEvent } from "../../shared/runtime-events";

export interface PageDraft {
  itemId: string;
  /** The page being changed; absent while a new one is written. */
  appId?: string;
  title?: string;
  add: boolean;
  html: string;
  done: boolean;
  /** The new page's own card, once it is in the chat. */
  shownAs?: string;
}

const drafts = new Map<string, PageDraft>();
const listeners = new Map<string, Set<() => void>>();
const leaving = new Map<string, ReturnType<typeof setTimeout>>();
/** How long a finished drawing stays while the page itself loads behind it. */
export const DRAFT_LINGER_MS = 1_400;

function put(threadId: string, draft: PageDraft | null): void {
  clearTimeout(leaving.get(threadId));
  leaving.delete(threadId);
  if (draft) drafts.set(threadId, draft);
  else if (!drafts.delete(threadId)) return;
  for (const listener of Array.from(listeners.get(threadId) ?? [])) listener();
}

function leave(threadId: string, draft: PageDraft): void {
  put(threadId, draft);
  leaving.set(threadId, setTimeout(() => put(threadId, null), DRAFT_LINGER_MS));
}

export function notePageDraft(event: RuntimeEvent): void {
  const { threadId } = event;
  const now = drafts.get(threadId);
  if (event.type === "page.draft") {
    if (!event.itemId) return;
    const same = now?.itemId === event.itemId ? now : undefined;
    // A window that came in late, or missed a frame, waits for the page itself.
    if (event.at > (same?.html.length ?? 0)) return;
    const appId = event.appId ?? same?.appId;
    return put(threadId, {
      itemId: event.itemId, add: event.add === true, done: event.done === true, html: (same?.html.slice(0, event.at) ?? "") + event.html,
      ...(appId ? { appId } : {}), ...(event.title ?? same?.title ? { title: event.title ?? same?.title } : {}),
    });
  }
  if (!now) return;
  if (event.type === "item.completed" && event.itemType === "tool" && event.itemId === now.itemId) {
    if (event.ok) leave(threadId, now);
    else put(threadId, null);
  } else if (event.type === "turn.completed" || event.type === "cap.exhausted" || event.type === "session.exited") {
    if (!leaving.has(threadId)) put(threadId, null);
  }
}

/** A page's card arrived in the chat: the one being written, when it is a new page. */
export function notePageShown(threadId: string, messageId: string): void {
  const now = drafts.get(threadId);
  if (now?.done && !now.appId && !now.shownAs) leave(threadId, { ...now, shownAs: messageId });
}

export const pageDraft = (threadId: string | undefined): PageDraft | null => (threadId ? drafts.get(threadId) ?? null : null);

export function usePageDraft(threadId: string | undefined): PageDraft | null {
  return useSyncExternalStore((listener) => {
    if (!threadId) return () => {};
    const set = listeners.get(threadId) ?? new Set();
    listeners.set(threadId, set.add(listener));
    return () => {
      set.delete(listener);
      if (!set.size) listeners.delete(threadId);
    };
  }, () => pageDraft(threadId), () => null);
}

export function resetPageDrafts(): void {
  for (const threadId of Array.from(drafts.keys())) put(threadId, null);
}
