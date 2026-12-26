/** How long an upload may take. Node's own `requestTimeout` gives a whole request five minutes however fast it comes; here
 * one from somebody signed in goes on while at least `bytes` of it arrive in every `windowMs`. Anything else still has to
 * be over in one window: a request nobody signed for, and the rest of a body that has already been answered. The same
 * rule is in companion/src/upload-pace.ts, which can't be imported here: change both. */
export const UPLOAD_PACE = Object.freeze({ windowMs: 300_000, bytes: 1024 ** 2 });
const LONG = Symbol.for("openmausbot.longUpload");

/** Somebody signed in sent `req`. Any copy of this module sees it. */
export function allowLongUpload(req) {
  req[LONG] = true;
}

/**
 * Puts the rule in place of `server`'s own `requestTimeout`. Its limit on the headers stays. It reads the socket's count,
 * so the body is left to its handler. `answer` is the whole reply an upload that is ended gets, if it had none.
 */
export function paceUploads(server, { windowMs, bytes } = UPLOAD_PACE, answer = "HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n") {
  server.requestTimeout = 0;
  server.on("checkExpectation", (_req, res) => res.writeHead(417, { connection: "close" }).end());
  server.on("request", (req, res) => {
    const { socket } = req;
    let seen = socket.bytesRead;
    const timer = setInterval(() => {
      if (req.complete) return stop();
      const slow = socket.bytesRead - seen < bytes;
      seen = socket.bytesRead;
      if (req[LONG] && !res.writableEnded && !slow) return;
      stop();
      if (res.headersSent || !socket.writable) socket.destroy();
      else socket.end(answer, () => socket.destroy());
    }, windowMs);
    timer.unref();
    const stop = () => clearInterval(timer);
    req.once("end", stop);
    req.once("close", stop);
  });
}
