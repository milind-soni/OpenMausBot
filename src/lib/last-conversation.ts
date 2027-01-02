import { popoutAddress } from "./chat-popout";

export const LAST_CONVERSATION_KEY = "openmausbot.lastConversation.v1";

export function readLastConversation(): string | null {
  try {
    return globalThis.localStorage?.getItem(LAST_CONVERSATION_KEY)?.trim() || null;
  } catch {
    return null;
  }
}

/** Every window of the app shares the key, and a chat's own window opens on the chat on its address: it remembers nothing,
 * so the main window still opens on its own last conversation. */
export function rememberConversation(id: string): void {
  if (popoutAddress()) return;
  try {
    globalThis.localStorage?.setItem(LAST_CONVERSATION_KEY, id);
  } catch {
  }
}
