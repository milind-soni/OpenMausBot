// Node 24-26's fetch (undici 7-8) can send a request on an idle kept-alive socket the peer has already closed; a fresh
// connection per request avoids that.
export const FRESH_CONNECTION = { connection: "close" } as const;

export function freshConnectionHeaders(headers?: ConstructorParameters<typeof Headers>[0]): Headers {
  const out = new Headers(headers);
  out.set("connection", "close");
  return out;
}

export function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

const TRANSIENT_CODES = new Set([
  "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "EPIPE", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND",
  "UND_ERR_SOCKET", "UND_ERR_CLOSED", "UND_ERR_CONNECT_TIMEOUT", "OTHER_SIDE_CLOSED",
]);

export function isTransientFetchError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  if (name === "AbortError" || name === "TimeoutError") return false;
  const cause = (error as { cause?: unknown }).cause;
  const code = (error as { code?: unknown }).code
    ?? (cause && typeof cause === "object" ? (cause as { code?: unknown }).code : undefined);
  if (typeof code === "string" && TRANSIENT_CODES.has(code)) return true;
  if (error instanceof TypeError) return true;
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && /fetch failed|socket|network|terminated|other side closed/i.test(message);
}

export interface ResponseRetryOptions {
  /** Total attempts, including the first. */
  attempts?: number;
  delayMs?: number;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
}

export type ResponseRetryOutcome =
  | { response: Response; attempts: number }
  | { error: unknown; attempts: number };

/** Retries transient network failures and HTTP statuses; deterministic responses and abort/timeout errors pass through. */
export async function retryTransientResponse(
  send: () => Promise<Response>,
  options: ResponseRetryOptions = {},
): Promise<ResponseRetryOutcome> {
  const attempts = Math.max(1, Math.floor(options.attempts ?? 3));
  const delayMs = Math.max(0, options.delayMs ?? 50);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (options.signal?.aborted) return { error: options.signal.reason ?? new Error("aborted"), attempts: attempt - 1 };
    let response: Response | undefined;
    try {
      response = await send();
    } catch (error) {
      if (!isTransientFetchError(error) || attempt >= attempts || options.signal?.aborted) {
        return { error, attempts: attempt };
      }
    }
    if (response) {
      if (!isTransientHttpStatus(response.status) || attempt >= attempts || options.signal?.aborted) {
        return { response, attempts: attempt };
      }
      await response.body?.cancel().catch(() => {});
    }
    if (delayMs > 0) await sleep(delayMs);
  }
  return { error: new Error("retry did not settle"), attempts };
}
