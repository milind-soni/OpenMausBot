import type { IncomingMessage, Server, ServerResponse } from "node:http";

/** A request may take as long as it needs to send its body while at least `bytes` of it arrive in every `windowMs`. That
 * ends one that stops, and one that sends a byte now and then. */
export interface UploadPace {
  windowMs: number;
  bytes: number;
}

export const UPLOAD_PACE: UploadPace = { windowMs: 300_000, bytes: 1024 ** 2 };

/** Calls `giveUp` once when `req` falls behind the pace. Reads the socket's count, so the body is left to its handler.
 * Returns what stops the watch. */
export function watchUploadPace(req: IncomingMessage, giveUp: () => void, { windowMs, bytes }: UploadPace = UPLOAD_PACE): () => void {
  const { socket } = req;
  let seen = socket.bytesRead;
  let timer: ReturnType<typeof setTimeout>;
  const arm = () => {
    timer = setTimeout(() => {
      if (req.complete) return;
      if (socket.bytesRead - seen < bytes) return giveUp();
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

/** Puts the pace in place of Node's `requestTimeout`, which gives a whole request five minutes however fast it comes. Its
 * limit on the headers stays. */
export function paceUploads(server: Server, pace?: UploadPace): void {
  server.requestTimeout = 0;
  server.on("request", (req: IncomingMessage, res: ServerResponse) => {
    watchUploadPace(req, () => {
      if (res.headersSent || !req.socket.writable) return void req.socket.destroy();
      req.socket.end("HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n", () => req.socket.destroy());
    }, pace);
  });
}
