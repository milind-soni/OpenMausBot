// How a reply reaches a paired device: never cached on the way, scrubbed as it streams when it is large, and in pieces
// the device has to take one by one, so a slow or vanished phone holds back its own reply and not this process's memory.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { createGzip, type Gzip } from "node:zlib";

import { createJsonScrubber } from "./json-scrub.ts";
import { acceptsGzip, GZIP_MIN_BYTES, gzipCandidate, varyOnEncoding } from "./tunnel-gzip.ts";

export const PRIVATE_RESPONSE_HEADERS = {
  "cache-control": "private, no-store",
  "cdn-cache-control": "no-store",
  "cloudflare-cdn-cache-control": "no-store",
  pragma: "no-cache",
  vary: "Authorization",
} as const;

/** Responses can cross a public CDN on the managed HTTPS endpoint, so none may
 * become a shared cache entry. Overrides the harness's own headers. */
export const privateHeaders = (headers: IncomingMessage["headers"] = {}): IncomingMessage["headers"] => ({
  ...headers,
  ...PRIVATE_RESPONSE_HEADERS,
});

/** Writes to a device and holds `source` back until that write has reached the socket. Paced by the write's own
 * callback, not the response's 'drain', which may never come for text on a chunked response: Node 24 counts the
 * response's side of it in bytes and the socket's in characters, so with enough of them outside ASCII `write` asks for a
 * wait that the socket never ends. Bytes are counted alike on both sides, so a plain `pipe` is safe. */
export function toDevice(res: ServerResponse, data: string | Buffer, source: Readable): void {
  let held = false;
  held = !res.write(data, () => {
    if (held) source.resume();
  });
  if (held) source.pause();
}

/** Sends `held` one piece at a time, each let go of once the device has taken it, then `after`. A piece that `prepare`
 * turns into nothing is skipped; a device that left ends it. */
function sendHeld(out: Writable, held: Buffer[], prepare: (chunk: Buffer) => string | Buffer | null, after: () => void): void {
  for (;;) {
    if (out.destroyed) return void (held.length = 0);
    const chunk = held.shift();
    if (!chunk) return after();
    const data = prepare(chunk);
    if (data === null) return void (held.length = 0);
    if (data.length === 0) continue;
    out.write(data, () => sendHeld(out, held, prepare, after));
    return;
  }
}

/** The harness's reply can end while what came before is still on its way to the device. */
function onEnd(harness: IncomingMessage, end: () => void): void {
  if (harness.readableEnded) end();
  else harness.on("end", end);
}

/** A JSON reply past the whole-body ceiling, scrubbed as it streams. Bytes that were never JSON go on verbatim, as a
 * small body's do; a body that stops being JSON after its start is out can only be cut off. What was held until the
 * ceiling goes out piece by piece: rewritten whole, it would stay in this process several times over until the device
 * had read it, and a phone that asked and vanished would never let go of it. */
export function streamScrubbedJson(harness: IncomingMessage, res: ServerResponse, held: Buffer[]): void {
  harness.pause();
  const status = harness.statusCode ?? 200;
  const scrubber = createJsonScrubber();
  const decoder = new StringDecoder("utf8");
  let first = "";
  try {
    // Enough of the start to tell whether this is JSON, and whether it is worth compressing.
    let taken = 0;
    while (taken < held.length && first.length < GZIP_MIN_BYTES) first += scrubber.write(decoder.write(held[taken++]));
    held.splice(0, taken);
  } catch {
    res.writeHead(status, privateHeaders(harness.headers));
    sendHeld(res, held, (chunk) => chunk, () => {
      harness.on("data", (chunk: Buffer) => toDevice(res, chunk, harness));
      onEnd(harness, () => res.end());
      harness.resume();
    });
    return;
  }
  const headers = { ...harness.headers };
  delete headers["content-length"];
  delete headers["content-encoding"];
  delete headers["transfer-encoding"];
  const reply = privateHeaders(headers);
  let zip: Gzip | null = null;
  // A phone tunnel gzips a whole JSON reply; this one is gzipped as it goes.
  if (gzipCandidate(res, status, reply, first)) {
    const vary = varyOnEncoding(reply.vary ?? res.getHeader("vary"));
    if (acceptsGzip(res.req.headers["accept-encoding"])) {
      res.writeHead(status, { ...reply, vary, "content-encoding": "gzip" });
      zip = createGzip();
      const gzipped = zip;
      gzipped.on("data", (chunk: Buffer) => toDevice(res, chunk, gzipped));
      gzipped.on("end", () => res.end());
      gzipped.on("error", () => res.destroy());
    } else {
      res.writeHead(status, { ...reply, vary });
    }
  } else {
    res.writeHead(status, reply);
  }
  const send = (text: string): void => {
    if (!zip) toDevice(res, text, harness);
    else if (!zip.write(text)) harness.pause();
  };
  const finish = (text: string): void => {
    if (zip) zip.end(text);
    else res.end(text);
  };
  const cut = (): void => {
    harness.destroy();
    zip?.destroy();
    res.destroy();
  };
  /** Null when the body stopped being JSON: the reply is cut. */
  const scrubbed = (chunk: Buffer): string | null => {
    try {
      return scrubber.write(decoder.write(chunk));
    } catch {
      cut();
      return null;
    }
  };
  const flow = (): void => {
    // zlib's own 'drain' is an ordinary stream's, and it holds the harness back while it compresses.
    zip?.on("drain", () => harness.resume());
    harness.on("data", (chunk: Buffer) => {
      const text = scrubbed(chunk);
      if (text) send(text);
    });
    onEnd(harness, () => {
      let rest: string;
      try {
        rest = scrubber.write(decoder.end()) + scrubber.end();
      } catch {
        return cut();
      }
      finish(rest);
    });
    harness.resume();
  };
  const out = zip ?? res;
  const rest = (): void => sendHeld(out, held, scrubbed, flow);
  if (first) out.write(first, rest);
  else rest();
}

/** Small, because a write counts as progress for `dropStalledDevice` only once the whole piece is out on Windows: a slow
 * phone has to manage one in the time a stalled one is given. */
const SEND_PIECE_BYTES = 64 * 1024;

/** Ends `res` with `text`, in pieces, each written once the one before it has reached the socket. */
export function endInPieces(res: ServerResponse, text: string): void {
  const body = Buffer.from(text);
  const from = (start: number): void => {
    if (res.destroyed) return;
    const end = start + SEND_PIECE_BYTES;
    if (end >= body.length) res.end(body.subarray(start));
    else res.write(body.subarray(start, end), () => from(end));
  };
  from(0);
}

/** A phone on the plain listener that takes none of a waiting reply for this long has left without closing. Its
 * connection can stay open for good (the phone's network stack may still answer), with the reply held here. An
 * encrypted session needs none of this: its own ping ends it. Node counts the last bytes that moved as a fresh start,
 * so a phone that vanished mid-reply is let go of after two to four minutes. */
export const STALLED_DEVICE_MS = 2 * 60_000;

/** The socket's timer restarts on every byte taken, so a slow phone keeps its reply; with nothing waiting to be sent
 * (an event stream between events, an answer the harness is still working on) the connection stays. */
export function dropStalledDevice(res: ServerResponse, ms: number): void {
  res.setTimeout(ms, () => {
    if (res.writableLength > 0) res.destroy();
  });
}
