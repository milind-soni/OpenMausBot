import { relayLink, type LiveEventSourceLike } from "./relay-server";

/** The server takes the event socket only from a cookie-signed-in browser; a page on this computer's own address is not one, so it keeps the event stream. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Browsers set `navigator.onLine` to false once only loopback is left, and loopback still reaches this page's server. In the
 * desktop app a loopback address can lead to another computer too (a paired one, a server added over SSH): only the app's own
 * page says that it is no remote client. */
export function serverOnThisComputer(): boolean {
  const page = globalThis.window;
  return !relayLink() && LOOPBACK_HOSTS.has(page?.location?.hostname ?? "") && (!page?.ogb?.platform || page.ogb.remoteClient?.active === false);
}

export function isDirectWebBrowser(): boolean {
  return typeof window !== "undefined" && typeof WebSocket === "function" && !window.ogb?.platform && !relayLink()
    && !serverOnThisComputer();
}

export function websocketEvents(url: string): LiveEventSourceLike {
  const endpoint = new URL(url, window.location.href);
  endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(endpoint);
  const adapter: LiveEventSourceLike = {
    onopen: null,
    onerror: null,
    onmessage: null,
    close: () => {
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      socket.close();
    },
  };
  socket.onerror = () => adapter.onerror?.();
  socket.onclose = () => adapter.onerror?.();
  socket.onmessage = (event) => {
    if (typeof event.data !== "string") return;
    let envelope: unknown;
    try { envelope = JSON.parse(event.data); } catch { return; }
    if (!envelope || typeof envelope !== "object" || !("frame" in envelope)) return;
    const frame = envelope.frame;
    if (!frame || typeof frame !== "object" || !("kind" in frame) || typeof frame.kind !== "string") return;
    const id = "id" in envelope ? envelope.id : undefined;
    if (id !== undefined && typeof id !== "string") return;
    adapter.onmessage?.({ data: JSON.stringify(frame), lastEventId: id });
  };
  return adapter;
}
