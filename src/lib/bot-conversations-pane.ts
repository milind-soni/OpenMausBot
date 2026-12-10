import { useSyncExternalStore } from "react";
import { railShown, usePlaces } from "./places";
import { SIDEBAR_AND_CONVERSATION_LIST_FIT, SIDEBAR_AND_CONVERSATION_LIST_WITH_RAIL_FIT, useMediaQuery } from "./use-media-query";

export const CONVERSATIONS_DISMISSED_KEY = "omb-bot-conversations-dismissed";

let memoryDismissed = false;
let memoryOverride: boolean | undefined;
const listeners = new Set<() => void>();

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function conversationsDismissed(): boolean {
  if (memoryOverride !== undefined) return memoryOverride;
  try {
    const store = storage();
    if (!store) return memoryDismissed;
    return store.getItem(CONVERSATIONS_DISMISSED_KEY) === "1";
  } catch {
    return memoryDismissed;
  }
}

function notify() {
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent) {
  if (event.key !== CONVERSATIONS_DISMISSED_KEY && event.key !== null) return;
  if (event.storageArea && event.storageArea !== storage()) return;
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1 && typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("storage", onStorage);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("storage", onStorage);
    }
  };
}

export function setConversationsDismissed(dismissed: boolean): void {
  memoryDismissed = dismissed;
  try {
    const store = storage();
    if (dismissed) store?.setItem(CONVERSATIONS_DISMISSED_KEY, "1");
    else if (typeof store?.removeItem === "function") store.removeItem(CONVERSATIONS_DISMISSED_KEY);
    else store?.setItem(CONVERSATIONS_DISMISSED_KEY, "0");
    memoryOverride = undefined;
  } catch {
    memoryOverride = dismissed;
  }
  notify();
}

export function useConversationsDismissed(): boolean {
  return useSyncExternalStore(subscribe, conversationsDismissed, () => false);
}

export function useConversationListFit(): boolean {
  const hasRail = railShown(usePlaces());
  return useMediaQuery(hasRail ? SIDEBAR_AND_CONVERSATION_LIST_WITH_RAIL_FIT : SIDEBAR_AND_CONVERSATION_LIST_FIT, true);
}
