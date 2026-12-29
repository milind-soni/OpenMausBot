// The token requests every MCP sign-in makes (server/mcp-oauth.ts): a form POST with the app's client proof, and the tokens
// out of its answer. Also used for MausBot's own Google app through the sign-in relay, which takes the same requests.
import { AsyncLocalStorage } from "node:async_hooks";
import { subscribe } from "node:diagnostics_channel";

import type { McpOAuthTokens } from "./mcp-oauth-store.ts";

export type TokenAuthMethod = "none" | "client_secret_post" | "client_secret_basic";

export interface ClientAuth {
  id: string;
  secret?: string;
  method: TokenAuthMethod;
  /** Issued by the server's dynamic registration, not configured: kept with the sign-in so refreshes can prove it. */
  registered?: boolean;
}

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_TOKEN_RESPONSE_BYTES = 256 * 1024;

/** Whether a token request reached the wire. Node's fetch (undici) announces each request it creates and the moment its
 * headers are written; a request created but never written was never seen by the server, whatever ended it (a timeout
 * while a stalled host was still connecting, say). A fetch that announces nothing is treated as maybe sent. */
export class TokenRequest {
  /** Settles once the request is on its way to the server. */
  readonly sent: Promise<void>;
  markSent!: () => void;
  readonly requests = new Set<object>();
  private written = false;
  private readonly abort = new AbortController();
  readonly signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);

  constructor() {
    this.sent = new Promise((resolve) => { this.markSent = () => { this.written = true; resolve(); }; });
  }

  get surelyUnsent(): boolean { return this.requests.size > 0 && !this.written; }

  /** Gives the request up if it has not left yet, and says whether that is certain. */
  abandonUnsent(): boolean {
    if (!this.surelyUnsent) return false;
    this.abort.abort();
    return true;
  }
}
const attempts = new AsyncLocalStorage<TokenRequest>();
const open = new Set<TokenRequest>();
const unsent = new WeakSet<object>();
subscribe("undici:request:create", (message) => { attempts.getStore()?.requests.add((message as { request: object }).request); });
subscribe("undici:client:sendHeaders", (message) => {
  const { request } = message as { request: object };
  for (const attempt of open) if (attempt.requests.has(request)) attempt.markSent();
});

/** RFC 6749 §2.3.1: Basic credentials are form-encoded first. */
const formEncoded = (value: string) => new URLSearchParams({ v: value }).toString().slice(2);

async function readBoundedJson(response: Response): Promise<{ body: Record<string, unknown>; tooLarge?: true; unreadable?: true }> {
  try {
    const lengthHeader = response.headers.get("content-length");
    const declared = lengthHeader === null ? NaN : Number(lengthHeader);
    if (Number.isFinite(declared) && declared > MAX_TOKEN_RESPONSE_BYTES) {
      await response.body?.cancel().catch(() => {});
      return { body: {}, tooLarge: true };
    }
    const reader = response.body?.getReader();
    let raw: string;
    if (!reader) {
      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > MAX_TOKEN_RESPONSE_BYTES) return { body: {}, tooLarge: true };
      raw = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    } else {
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          size += value.byteLength;
          if (size > MAX_TOKEN_RESPONSE_BYTES) return { body: {}, tooLarge: true };
          chunks.push(value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      raw = new TextDecoder().decode(Buffer.concat(chunks));
    }
    const parsed: unknown = JSON.parse(raw);
    return { body: parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {} };
  } catch {
    // The answer's headers arrived but its body did not: a reply lost on its way here, not one that issued nothing.
    return { body: {}, unreadable: true };
  }
}

/** `retryAfter`: the answer's Retry-After, for a server that asked to wait. */
export async function postForm(
  url: string,
  form: Record<string, string>,
  client?: ClientAuth,
  fetchImpl: typeof fetch = fetch,
  attempt = new TokenRequest(),
): Promise<{ status: number; body: Record<string, unknown>; retryAfter: string | null; tooLarge?: true; unreadable?: true }> {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
  const fields = { ...form };
  if (client?.method === "client_secret_basic" && client.secret) {
    headers.authorization = `Basic ${Buffer.from(`${formEncoded(client.id)}:${formEncoded(client.secret)}`).toString("base64")}`;
  } else if (client) {
    fields.client_id = client.id;
    if (client.method === "client_secret_post" && client.secret) fields.client_secret = client.secret;
  }
  open.add(attempt);
  let response: Response;
  try {
    response = await attempts.run(attempt, () => fetchImpl(url, {
      method: "POST",
      headers,
      body: new URLSearchParams(fields).toString(),
      redirect: "error",
      signal: attempt.signal,
    }));
  } catch (error) {
    if (attempt.surelyUnsent && typeof error === "object" && error !== null) unsent.add(error);
    throw error;
  } finally {
    open.delete(attempt);
  }
  const { body, tooLarge, unreadable } = await readBoundedJson(response);
  return { status: response.status, body, retryAfter: response.headers.get("retry-after"), ...(tooLarge ? { tooLarge } : {}), ...(unreadable ? { unreadable } : {}) };
}

/** Failures before the connection opened: the request never left, so nothing was presented. */
const NOT_CONNECTED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN", "UND_ERR_CONNECT_TIMEOUT"]);
export function neverSent(error: unknown): boolean {
  if (typeof error === "object" && error !== null && unsent.has(error)) return true;
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === "string" && NOT_CONNECTED.has(code);
}

/** `carryScope`: an answer that names no scope keeps the earlier ones (RFC 6749 section 5.1), for the Google sign-in, whose
 * services each count only with their scopes. Other servers keep only what an answer names, as they always have. */
export function tokensFrom(body: Record<string, unknown>, previous?: McpOAuthTokens, carryScope = false): McpOAuthTokens | null {
  if (typeof body.access_token !== "string" || !body.access_token) return null;
  const refresh = typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : previous?.refresh;
  return {
    access: body.access_token,
    ...(refresh ? { refresh } : {}),
    ...(typeof body.expires_in === "number" && body.expires_in > 0 ? { expiresAt: Date.now() + body.expires_in * 1000 } : {}),
    ...(typeof body.scope === "string" ? { scope: body.scope } : carryScope && previous?.scope ? { scope: previous.scope } : {}),
  };
}
