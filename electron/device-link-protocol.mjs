// One WebSocket between a lent computer and My Cloud carries many TCP streams. My Cloud opens one for each connection
// its browsers make, the computer connects it, and each side sends a stream's bytes only while the other has room for
// them, so neither end buffers more than a window per stream.
//
// Text frames are JSON: open {id, host, port}, {id, chrome: true} or {id, preview: port} (the server), opened {id} / refused {id, reason} / failed {id, reason} (the
// computer), credit {id, bytes}, end {id}, close {id}, ping / pong, and hello {seenAs} (My Cloud, once). A binary frame
// is a stream's bytes: its id as 4 bytes, big-endian, then at most MAX_CHUNK bytes.

export const linkPath = (computerId) => `/api/shared-computers/${computerId}/link`;
/** Close codes My Cloud sends: going to sleep (the computer waits for it to wake), and lending there ended. */
export const LINK_ASLEEP = 4001;
export const LINK_ENDED = 4002;
export const STREAM_WINDOW = 256 * 1024;
export const MAX_CHUNK = 64 * 1024;
export const MAX_STREAMS = 128;
export const OPEN_MS = 20_000;
/** Writes a stream may have waiting on its socket at once; the peer's bytes that come meanwhile wait here in blocks. */
const MAX_WRITES = 64;
const MAX_ID = 0xffff_ffff;

const header = (id) => { const bytes = Buffer.allocUnsafe(4); bytes.writeUInt32BE(id); return bytes; };
const validId = (id) => Number.isInteger(id) && id > 0 && id <= MAX_ID;

/**
 * `send(frame)` writes a string or Buffer to the WebSocket. `accept(target)`, on the computer's side only, connects a
 * stream My Cloud opened and answers `{ socket }`, `{ refused }` or `{ failed }`. `traffic()` is called whenever bytes move.
 */
export function createLinkMux({ send, accept = null, window = STREAM_WINDOW, maxStreams = MAX_STREAMS, openMs = OPEN_MS, traffic = () => {} }) {
  const streams = new Map();
  let nextId = 1;
  let closed = false;
  const control = (message) => { if (!closed) send(JSON.stringify(message)); };

  const stream = (id) => ({ id, socket: null, pending: [], room: window, unread: 0, consumed: 0, credited: 0, queued: [], writes: 0, ended: false, endSent: false, peerEnded: false, endedHere: false, settle: null, timer: null });

  /** Sends what the peer has room for; a socket whose bytes wait for room is paused. */
  const flush = (entry) => {
    while (entry.pending.length && entry.room > 0 && !closed) {
      const chunk = entry.pending[0];
      const size = Math.min(chunk.length, entry.room, MAX_CHUNK);
      if (size === chunk.length) entry.pending.shift(); else entry.pending[0] = chunk.subarray(size);
      entry.room -= size;
      send(Buffer.concat([header(entry.id), chunk.subarray(0, size)]));
      traffic();
    }
    if (entry.pending.length) { entry.socket?.pause(); return; }
    entry.socket?.resume();
    if (entry.ended && !entry.endSent) { entry.endSent = true; control({ t: "end", id: entry.id }); }
  };

  const forget = (entry, tellPeer) => {
    if (streams.get(entry.id) !== entry) return;
    streams.delete(entry.id);
    clearTimeout(entry.timer);
    if (tellPeer) control({ t: "close", id: entry.id });
    entry.settle?.({ failed: "refused" });
    entry.settle = null;
    entry.socket?.destroy();
  };

  /** The peer's bytes were written here: room for that much more is sent back once a quarter window has drained. */
  const drained = (entry, size) => {
    entry.consumed += size;
    if (entry.consumed - entry.credited >= window / 4 && streams.get(entry.id) === entry) {
      control({ t: "credit", id: entry.id, bytes: entry.consumed - entry.credited });
      entry.credited = entry.consumed;
    }
  };

  const writeOut = (entry, bytes) => {
    entry.writes += 1;
    entry.socket.write(bytes, (error) => {
      entry.writes -= 1;
      if (error) return;
      drained(entry, bytes.length);
      if (streams.get(entry.id) === entry) pump(entry);
    });
  };

  /** Hands what waits to the socket, a few writes at a time, and ends it once the peer ended and nothing waits. */
  const pump = (entry) => {
    if (!entry.socket) return;
    while (entry.writes < MAX_WRITES && entry.queued.length) {
      const next = entry.queued.shift();
      writeOut(entry, next.block.subarray(0, next.used));
    }
    if (entry.peerEnded && !entry.queued.length && !entry.endedHere) { entry.endedHere = true; entry.socket.end(); }
  };

  /** The peer's bytes, for this side's socket. While writes wait on it (or before it is connected) they are kept in
   * blocks of MAX_CHUNK, so a peer sending a byte a frame holds no more here than the window, never a write per byte. */
  const write = (entry, bytes) => {
    if (entry.socket && entry.writes < MAX_WRITES && !entry.queued.length) return writeOut(entry, Buffer.from(bytes));
    let last = entry.queued.at(-1);
    if (!last || last.used + bytes.length > last.block.length) entry.queued.push(last = { block: Buffer.allocUnsafe(Math.max(MAX_CHUNK, bytes.length)), used: 0 });
    last.used += bytes.copy(last.block, last.used);
  };

  const attach = (entry, socket, early = []) => {
    entry.socket = socket;
    // The socket's end is the peer's to give: one whose own side ended keeps writing what is still waiting here, and
    // pump() ends it once the peer ended and nothing waits. (Node would otherwise end it with the readable side.)
    socket.allowHalfOpen = true;
    socket.on("data", (chunk) => { entry.pending.push(chunk); flush(entry); });
    socket.on("end", () => { entry.ended = true; flush(entry); });
    socket.on("close", () => forget(entry, true));
    socket.on("error", () => socket.destroy());
    pump(entry);
    for (const chunk of early) if (chunk.length) entry.pending.push(chunk);
    flush(entry);
  };

  const onControl = (message) => {
    const entry = validId(message?.id) ? streams.get(message.id) : undefined;
    switch (message?.t) {
      case "open": {
        if (!accept || !validId(message.id) || streams.has(message.id)) return;
        if (streams.size >= maxStreams) return control({ t: "failed", id: message.id, reason: "busy" });
        const opening = stream(message.id);
        streams.set(opening.id, opening);
        void Promise.resolve().then(() => accept(message.chrome === true ? { chrome: true } : message.preview !== undefined ? { preview: message.preview } : { host: message.host, port: message.port })).catch(() => ({ failed: "unreachable" })).then((result) => {
          if (streams.get(opening.id) !== opening || closed) { result?.socket?.destroy(); return; }
          if (result?.socket) { control({ t: "opened", id: opening.id }); attach(opening, result.socket); return; }
          streams.delete(opening.id);
          control(result?.refused ? { t: "refused", id: opening.id, reason: result.refused } : { t: "failed", id: opening.id, reason: result?.failed ?? "unreachable" });
        });
        return;
      }
      case "opened":
        if (!entry?.settle) return;
        clearTimeout(entry.timer);
        entry.settle({ join: (socket, early) => attach(entry, socket, early), cancel: () => forget(entry, true) });
        entry.settle = null;
        return;
      case "refused":
      case "failed":
        if (!entry?.settle) return;
        clearTimeout(entry.timer);
        streams.delete(entry.id);
        entry.settle(message.t === "refused" ? { refused: String(message.reason) } : { failed: String(message.reason) });
        entry.settle = null;
        return;
      case "credit":
        if (!entry || !Number.isInteger(message.bytes) || message.bytes <= 0) return;
        entry.room += message.bytes;
        // More room than a window means the peer is not counting what it was sent: the stream is not to be trusted.
        if (entry.room > window) return forget(entry, true);
        return flush(entry);
      case "end":
        if (!entry) return;
        entry.peerEnded = true;
        pump(entry);
        return;
      case "close":
        if (entry) forget(entry, false);
        return;
    }
  };

  const onData = (frame) => {
    // A frame with no bytes moves nothing and takes no room, so it would only queue a write: it is dropped.
    if (frame.length <= 4) return;
    const entry = streams.get(frame.readUInt32BE(0));
    if (!entry || entry.settle) return;
    const bytes = frame.subarray(4);
    entry.unread += bytes.length;
    // Bytes beyond the room this side gave: the peer ignores flow control, so the stream ends.
    if (entry.unread - entry.credited > window) return forget(entry, true);
    traffic();
    write(entry, bytes);
  };

  return {
    /** A WebSocket message: a JSON control frame, or a stream's bytes. */
    receive(data) {
      if (closed) return;
      if (typeof data === "string") {
        let message;
        try { message = JSON.parse(data); } catch { return; }
        onControl(message);
        return;
      }
      onData(Buffer.isBuffer(data) ? data : Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data));
    },
    /** My Cloud's side: a stream to `host:port`, or to the computer's Chrome, through the computer. `{ gone }` when the link ended before it answered. */
    open(target) {
      if (closed) return Promise.resolve({ gone: true });
      if (streams.size >= maxStreams) return Promise.resolve({ failed: "busy" });
      while (streams.has(nextId)) nextId = nextId >= MAX_ID ? 1 : nextId + 1;
      const entry = stream(nextId);
      nextId = nextId >= MAX_ID ? 1 : nextId + 1;
      streams.set(entry.id, entry);
      return new Promise((settle) => {
        entry.settle = settle;
        // No answer this long: the link is not carrying anything, so the connection goes another way.
        entry.timer = setTimeout(() => { if (entry.settle) { entry.settle({ gone: true }); entry.settle = null; forget(entry, true); } }, openMs);
        entry.timer.unref?.();
        control(target.chrome === true ? { t: "open", id: entry.id, chrome: true } : "preview" in target ? { t: "open", id: entry.id, preview: target.preview } : { t: "open", id: entry.id, host: target.host, port: target.port });
      });
    },
    get size() { return streams.size; },
    /** The link ended: every stream ends with it, and one still opening goes another way. */
    close() {
      if (closed) return;
      closed = true;
      for (const entry of streams.values()) {
        streams.delete(entry.id);
        clearTimeout(entry.timer);
        entry.settle?.({ gone: true });
        entry.settle = null;
        entry.socket?.destroy();
      }
    },
  };
}
