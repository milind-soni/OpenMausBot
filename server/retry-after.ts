/** The wait an answer's Retry-After asks for, in seconds or as a date; undefined when it names none that lies ahead. */
export function retryAfterSeconds(headers: Headers): number | undefined {
  const header = headers.get("retry-after") ?? "";
  const seconds = Number(header);
  const wait = Number.isFinite(seconds) ? seconds : (Date.parse(header) - Date.now()) / 1000;
  return Number.isFinite(wait) && wait > 0 ? wait : undefined;
}

/** True when the link refused or dropped a request, or no connection could be made. False when the request ran into its
 * own time limit: the other side may only be slow. */
export function linkFailed(error: unknown): boolean {
  return !(error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"));
}

const LONGEST_RETRY_MS = 60_000;
/** For this long after the link dropped the next poll is never far off; an offline computer then asks once a minute. */
const FRESH_DROP_MS = 60_000;
const FRESH_DROP_RETRY_MS = 5_000;

/** `droppedFor`: how long the link has been failing; null when the service itself failed or was too slow. */
export function retryDelay(failures: number, droppedFor: number | null): number {
  const growing = 1_000 * 2 ** Math.min(failures, 6);
  if (droppedFor === null || droppedFor >= FRESH_DROP_MS) return Math.min(LONGEST_RETRY_MS, growing);
  // Every install loses the service at the same moment when the service restarts, so they come back spread out.
  return Math.min(FRESH_DROP_RETRY_MS, growing) * (0.75 + Math.random() / 4);
}
