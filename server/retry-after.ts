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
