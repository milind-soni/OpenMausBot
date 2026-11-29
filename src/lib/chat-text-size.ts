import { CHAT_TEXT_SIZE_IDS } from "../../shared/app-settings";
import { windowPrefChanged } from "./window-pref-changes";

export { CHAT_TEXT_SIZE_IDS };
export type ChatTextSizeId = (typeof CHAT_TEXT_SIZE_IDS)[number];

export const DEFAULT_CHAT_TEXT_SIZE: ChatTextSizeId = "medium";

export const CHAT_TEXT_SIZE_KEY = "omb-chat-text-size";

function isChatTextSizeId(value: unknown): value is ChatTextSizeId {
  return (CHAT_TEXT_SIZE_IDS as readonly unknown[]).includes(value);
}

function getStore(): Storage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

export function readChatTextSize(): ChatTextSizeId {
  try {
    const stored = getStore()?.getItem(CHAT_TEXT_SIZE_KEY);
    return isChatTextSizeId(stored) ? stored : DEFAULT_CHAT_TEXT_SIZE;
  } catch {
    return DEFAULT_CHAT_TEXT_SIZE;
  }
}

export function applyChatTextSize(id: ChatTextSizeId): void {
  if (id === DEFAULT_CHAT_TEXT_SIZE) delete document.documentElement.dataset.chatTextSize;
  else document.documentElement.dataset.chatTextSize = id;
  try {
    getStore()?.setItem(CHAT_TEXT_SIZE_KEY, id);
  } catch {
    // Storage can be full or blocked in private mode; the size still applies this session.
  }
  windowPrefChanged();
}
