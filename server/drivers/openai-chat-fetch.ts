import type { Agent } from "undici";
import { assertPromptAllowed, type PromptSubmission } from "./prompt-submission.ts";

// Node's fetch (undici 7.29 in Electron 43, 8.9 in Node 26) fails a request after 300 s without response headers
// or body bytes, whatever its signal allows. A local model sends nothing until its first token.
export const FETCH_LIMIT_MS = 300_000;
let unlimitedAgent: Agent | undefined;

export async function fetchPastLimit(url: string, init: RequestInit, dispatch = (send: () => Promise<Response>) => send()): Promise<Response> {
  const { Agent: UndiciAgent, fetch: fetchWithoutLimits } = (await import("undici")).default;
  unlimitedAgent ??= new UndiciAgent({ headersTimeout: 0, bodyTimeout: 0 });
  return dispatch(() => fetchWithoutLimits(url, { ...init, dispatcher: unlimitedAgent } as Parameters<typeof fetchWithoutLimits>[1]) as unknown as Promise<Response>);
}

export function fetchChatPrompt(
  url: string,
  init: RequestInit & { signal: AbortSignal },
  timeoutMs: number,
  submission: PromptSubmission,
): Promise<Response> {
  const dispatch = (send: () => Promise<Response>) => {
    init.signal.throwIfAborted();
    assertPromptAllowed(submission);
    const submitted = send();
    submission.onPromptSubmitted?.();
    return submitted;
  };
  return timeoutMs > FETCH_LIMIT_MS ? fetchPastLimit(url, init, dispatch) : dispatch(() => fetch(url, init));
}

/** Stop this completion's wait without cancelling model preparation shared with other turns. */
export function prepareChatModel(prepare: () => Promise<string>, signal: AbortSignal): Promise<string> {
  let cleanup = () => {};
  return new Promise<string>((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    cleanup = () => signal.removeEventListener("abort", abort);
    prepare().then(resolve, reject);
  }).finally(() => cleanup());
}

/** An error body's detail is truncated for display anyway; reading it whole would let a broken endpoint OOM the server. */
export const ERROR_BODY_LIMIT_BYTES = 64 * 1024;

/** A kept body, with the raw byte count the limit is measured on: `TextDecoder` drops a leading BOM, so the decoded
 * length can be smaller than what was read. */
type BoundedRead = { text: string; bytes: number };

async function readBounded(response: Response, limit: number, strict: boolean): Promise<BoundedRead> {
  if (!response.body) {
    const text = await (strict ? response.text() : response.text().catch(() => ""));
    return { text, bytes: Buffer.byteLength(text) };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value.subarray(0, Math.max(0, limit - bytes)));
      bytes += value.byteLength;
      if (bytes >= limit) break;
    }
  } catch (error) {
    // A cut-off error body still names the status; the detail is best-effort.
    if (strict) throw error;
  } finally {
    await reader.cancel().catch(() => {});
  }
  return { text: new TextDecoder().decode(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))), bytes };
}

export async function readBoundedText(response: Response, limit: number): Promise<string> {
  return (await readBounded(response, limit, false)).text;
}

/** A success body's JSON, read only up to a byte limit: a broken or hostile endpoint cannot OOM the server with one reply. */
export const JSON_BODY_LIMIT_BYTES = 8 * 1024 * 1024;

/** A cut-off JSON body is an error, not data: the read error goes on to the retry policy, which a parse error would skip. */
export async function readBoundedJson(response: Response, limit: number): Promise<unknown> {
  const { text, bytes } = await readBounded(response, limit + 1, true);
  if (bytes > limit) throw new Error(`response too large (over ${limit} bytes)`);
  return JSON.parse(text) as unknown;
}
