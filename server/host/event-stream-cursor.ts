// The live event stream's cursor and heartbeat, as server/index.ts reads them.

/** What a stream was sent: every frame up to `seq`, and of a merged replay that covers the frames after it up to
 * `run.end`, each text whose last word came at or before `run.upTo`. */
export interface StreamCursor {
  seq: number;
  run?: { end: number; upTo: number };
}

/** `<stream id>:<seq>`, or `<stream id>:<seq>:<end>:<upTo>` inside a merged replay. */
export function streamCursorText(streamId: string, { seq, run }: StreamCursor): string {
  return run ? `${streamId}:${seq}:${run.end}:${run.upTo}` : `${streamId}:${seq}`;
}

/** The cursor in Last-Event-ID or `since`; null when it is missing, malformed or from another run of the server, whose
 * numbers started again at 1. */
export function parseStreamCursor(streamId: string, raw: string | string[] | undefined): StreamCursor | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) return null;
  const [stream, ...parts] = value.split(":");
  if (stream !== streamId || (parts.length !== 1 && parts.length !== 3)) return null;
  const numbers = parts.map(Number);
  if (parts.includes("") || !numbers.every((number) => Number.isSafeInteger(number) && number >= 0)) return null;
  const [seq, end, upTo] = numbers as [number, number?, number?];
  if (end === undefined || upTo === undefined) return { seq };
  return seq < upTo && upTo < end ? { seq, run: { end, upTo } } : null;
}

/** The stream's heartbeat interval: whole milliseconds within Node's 1–2^31-1 timer range, else 15 seconds. */
export function streamHeartbeatMs(configured: string | undefined): number {
  const ms = Number(configured);
  return Number.isFinite(ms) && ms >= 1 && ms <= 2_147_483_647 ? Math.floor(ms) : 15_000;
}
