// The live event stream's cursor and heartbeat, as server/index.ts reads them.

/** The sequence number in a cursor (`<stream id>:<seq>`, from Last-Event-ID or `since`); null when it is missing,
 * malformed or from another run of the server, whose numbers started again at 1. */
export function streamCursorSeq(streamId: string, raw: string | string[] | undefined): number | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) return null;
  const [stream, seq] = value.split(":");
  if (stream !== streamId) return null;
  const parsed = Number(seq);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/** The stream's heartbeat interval: the configured milliseconds when that is a positive number, else 15 seconds. */
export function streamHeartbeatMs(configured: string | undefined): number {
  const ms = Number(configured);
  return Number.isFinite(ms) && ms > 0 ? ms : 15_000;
}
