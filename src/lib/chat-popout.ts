// A chat in a window of its own, which the desktop opens (electron/chat-popout-windows.mjs): `popout=1` on the page's
// address says this page is one, and the page asks for a window with a chat link. The window keeps its address, so a
// reload finds the same chat.

let popout: boolean | undefined;

/** Whether this page is a chat's own window: `popout=1` on its address, read once a page load. */
export function popoutAddress(): boolean {
  if (popout === undefined) popout = new URLSearchParams(window.location.search).get("popout") === "1";
  return popout;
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
