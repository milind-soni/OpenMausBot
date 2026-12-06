export const CHAT_TEXT_SIZE_IDS = ["small", "medium", "large"] as const;
export type ChatTextSizeId = (typeof CHAT_TEXT_SIZE_IDS)[number];

const DEFAULT_CHAT_TEXT_SIZE: ChatTextSizeId = "medium";
const CHAT_TEXT_SIZE_KEY = "omb-chat-text-size";
let sessionSize: ChatTextSizeId | undefined;

export function readChatTextSize(): ChatTextSizeId {
  if (sessionSize) return sessionSize;
  try {
    const stored = localStorage.getItem(CHAT_TEXT_SIZE_KEY);
    return CHAT_TEXT_SIZE_IDS.find((size) => size === stored) ?? DEFAULT_CHAT_TEXT_SIZE;
  } catch {
    return DEFAULT_CHAT_TEXT_SIZE;
  }
}

export function applyChatTextSize(size: ChatTextSizeId): void {
  if (size === DEFAULT_CHAT_TEXT_SIZE) delete document.documentElement.dataset.chatTextSize;
  else document.documentElement.dataset.chatTextSize = size;
  try {
    localStorage.setItem(CHAT_TEXT_SIZE_KEY, size);
    sessionSize = undefined;
  } catch {
    sessionSize = size;
  }
}
