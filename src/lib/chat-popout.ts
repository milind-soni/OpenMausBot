// A chat in a window of its own, which the desktop opens (electron/chat-popout-windows.mjs): `popout=1` on the page's
// address says this page is one, and the page asks for a window with a chat link. The window keeps its address, so a
// reload finds the same chat.

let popout: boolean | undefined;
let chat: { thread: string; bot: string | null } | null | undefined;

/** Whether this page is a chat's own window: `popout=1` on its address, read once a page load. */
export function popoutAddress(): boolean {
  if (popout === undefined) popout = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("popout") === "1";
  return popout;
}

/** The chat a chat's own window was opened for: `thread` and `bot` on its address, which takeThreadLinkFromLocation
 * keeps there. Null in any other page, and in one whose address names no thread. */
export function popoutChat(): { thread: string; bot: string | null } | null {
  if (chat === undefined) {
    const params = popoutAddress() ? new URLSearchParams(window.location.search) : null;
    const thread = params?.get("thread") ?? null;
    chat = thread !== null && params !== null ? { thread, bot: params.get("bot") } : null;
  }
  return chat;
}

/**
 * Opens a chat in a window of its own, where the desktop can (its capability, then its bridge); null in a browser, on a
 * remote server's page, or on an older app.
 */
export function openChatWindow(capabilities: Pick<DesktopCapabilities, "chatWindows"> | undefined): ((threadId: string, botId: string) => void) | null {
  const bridge = capabilities?.chatWindows === true ? window.ogb?.chatPopout : undefined;
  return bridge
    ? (threadId, botId) => void bridge.open(`openmausbot://thread/${encodeURIComponent(threadId)}?bot=${encodeURIComponent(botId)}`).catch(() => undefined)
    : null;
}
