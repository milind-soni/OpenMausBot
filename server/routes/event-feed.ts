import type { IncomingMessage, ServerResponse } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { isSameOrigin, type RequestAuth } from "../request-auth.ts";
import { deliverSseFrame, openSseHeartbeat, SSE_MAX_BUFFERED_BYTES, subscribeHeartbeat } from "../sse-fanout.ts";
import type { Upgrades } from "./upgrades.ts";

export interface EventWriter {
  send(kind: string, json: string, id?: string): boolean;
  close(): void;
}

/** Room for a frame's id and its framing on the wire. */
const FRAME_OVERHEAD_BYTES = 64;

/** Everything `subscribe` sends before it returns, which is the hello and then what a returning stream missed, goes out
 * once it is known to fit. A stream that would be cut off while it catches up comes back to the same frames each time,
 * so it is told to load everything again instead. */
function openFeed(subscribe: (writer: EventWriter) => void, writer: EventWriter, maxBytes: number): void {
  const opening: Parameters<EventWriter["send"]>[] = [];
  let opened = false, bytes = 0;
  subscribe({ close: writer.close, send(...frame) {
    if (opened) return writer.send(...frame);
    if (bytes > maxBytes) return true;
    bytes += Buffer.byteLength(frame[1]) + FRAME_OVERHEAD_BYTES;
    if (bytes <= maxBytes || !opening.length) opening.push(frame);
    return true;
  } });
  opened = true;
  // Taken out: `send` holds `opening` for as long as the stream is open.
  const frames = opening.splice(0), hello = frames[0];
  if (hello?.[0] === "hello" && bytes > maxBytes) {
    writer.send("hello", JSON.stringify({ ...JSON.parse(hello[1]), resumed: false }));
    return;
  }
  for (const frame of frames) if (!writer.send(...frame)) return;
}

export function createEventFeed(upgrades: Upgrades, everyMs: number, sessionLive: (id: string) => boolean, maxBytes = SSE_MAX_BUFFERED_BYTES) {
  upgrades.route(path => path === "/api/events");
  const sockets = new WebSocketServer({ noServer: true, clientTracking: false, perMessageDeflate: false, maxPayload: 128 });
  return (req: IncomingMessage, res: ServerResponse, auth: RequestAuth, subscribe: (writer: EventWriter) => void, onClose: () => void): void => {
    const live = () => auth.kind === "loopback" || sessionLive(auth.session.id);
    const pending = upgrades.pending(req);
    const query = new URLSearchParams(req.url?.split("?")[1]);
    const start = (writer: EventWriter) => query.get("replay") === "merged"
      ? openFeed(subscribe, writer, maxBytes)
      : subscribe(writer);
    if (!pending) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
      const close = openSseHeartbeat(res, { everyMs, live, onClose });
      const sink = { res, close, abort: close.abort, backpressured: false };
      req.socket.setTimeout(0);
      res.once("close", close);
      start({ close, send(kind, json, id) {
        if (deliverSseFrame(sink, kind, `${id === undefined ? "" : `id: ${id}\n`}data: ${json}\n\n`) !== "disconnected") return true;
        close.abort();
        return false;
      } });
      return;
    }
    if (auth.kind !== "session" || auth.via !== "cookie" || !req.headers.origin || !isSameOrigin(req) || !live()) {
      res.writeHead(403).end();
      return;
    }
    if (pending.socket.destroyed) return;
    pending.release();
    sockets.handleUpgrade(req, pending.socket, pending.head, ws => {
      let open = true;
      let stopHeartbeat: (() => void) | undefined;
      const close = () => {
        if (!open) return;
        open = false;
        stopHeartbeat?.();
        onClose();
        ws.terminate();
      };
      const send = (kind: string, json: string, id?: string): boolean => {
        if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > SSE_MAX_BUFFERED_BYTES || auth.session.expiresAt <= Date.now()) {
          close();
          return false;
        }
        if (kind !== "screen" || !ws.bufferedAmount) ws.send(id === undefined ? `{"frame":${json}}` : `{"id":${JSON.stringify(id)},"frame":${json}}`);
        return true;
      };
      stopHeartbeat = subscribeHeartbeat(everyMs, () => {
        if (live()) send("ping", '{"kind":"ping"}');
        else close();
      });
      ws.once("error", close);
      ws.once("close", close);
      ws.once("message", close);
      start({ send, close });
    });
  };
}
