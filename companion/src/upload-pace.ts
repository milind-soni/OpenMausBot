import type { IncomingMessage, Server, ServerResponse } from "node:http";

/** How long an upload may take. Node's own `requestTimeout` gives a whole request five minutes however fast it comes; here
 * one from somebody signed in goes on while at least `bytes` of it arrive in every `windowMs`. Anything else still has to
 * be over in one window: a request nobody signed for, and the rest of a body that has already been answered. The same
 * rule is in electron/upload-pace.mjs, which can't be imported here: change both. */
export interface UploadPace {
  windowMs: number;
  bytes: number;
}

export const UPLOAD_PACE: UploadPace = { windowMs: 300_000, bytes: 1024 ** 2 };
const LONG = Symbol.for("openmausbot.longUpload");

/** Somebody signed in sent `req`. Any copy of this module sees it. */
export function allowLongUpload(req: IncomingMessage): void {
  Object.assign(req, { [LONG]: true });
}

/** Calls `giveUp` once when `req` may not go on. It reads the socket's count, so the body is left to its handler. Returns
 * what stops the watch. */
export function watchUploadPace(req: IncomingMessage, res: ServerResponse, giveUp: () => void, { windowMs, bytes }: UploadPace = UPLOAD_PACE): () => void {
  const { socket } = req;
  let seen = socket.bytesRead;
  let timer: ReturnType<typeof setTimeout>;
  const arm = () => {
    timer = setTimeout(() => {
      if (req.complete) return;
      if (!(LONG in req) || res.writableEnded || socket.bytesRead - seen < bytes) return giveUp();
      seen = socket.bytesRead;
      arm();
    }, windowMs);
    timer.unref?.();
  };
  arm();
  const stop = () => clearTimeout(timer);
  req.once("end", stop);
  req.once("close", stop);
  return stop;
}

/** Puts the rule in place of `server`'s own `requestTimeout`. Its limit on the headers stays. */
export function paceUploads(server: Server, pace?: UploadPace): void {
  server.requestTimeout = 0;
  server.on("checkExpectation", (_req, res) => res.writeHead(417, { connection: "close" }).end());
  server.on("request", (req: IncomingMessage, res: ServerResponse) => {
    watchUploadPace(req, res, () => {
      if (res.headersSent || !req.socket.writable) return void req.socket.destroy();
      req.socket.end("HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n", () => req.socket.destroy());
    }, pace);
  });
}
