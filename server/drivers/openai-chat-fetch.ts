import type { Agent } from "undici";

// Node's fetch (undici 7.29 in Electron 43, 8.9 in Node 26) fails a request after 300 s without response headers
// or body bytes, whatever its signal allows. A local model sends nothing until its first token.
export const FETCH_LIMIT_MS = 300_000;
let unlimitedAgent: Agent | undefined;

export async function fetchPastLimit(url: string, init: RequestInit): Promise<Response> {
  const { Agent: UndiciAgent, fetch: fetchWithoutLimits } = (await import("undici")).default;
  unlimitedAgent ??= new UndiciAgent({ headersTimeout: 0, bodyTimeout: 0 });
  return fetchWithoutLimits(url, { ...init, dispatcher: unlimitedAgent } as Parameters<typeof fetchWithoutLimits>[1]) as unknown as Promise<Response>;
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

export async function readBoundedText(response: Response, limit: number): Promise<string> {
  if (!response.body) return response.text().catch(() => "");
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
  } catch {
    // A cut-off error body still names the status; the detail is best-effort.
  } finally {
    await reader.cancel().catch(() => {});
  }
  return new TextDecoder().decode(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))));
}
