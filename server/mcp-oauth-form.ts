// The token requests every MCP sign-in makes (server/mcp-oauth.ts): a form POST with the app's client proof, and the tokens
// out of its answer. Also used for MausBot's own Google app through the sign-in relay, which takes the same requests.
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

/** RFC 6749 §2.3.1: Basic credentials are form-encoded first. */
const formEncoded = (value: string) => new URLSearchParams({ v: value }).toString().slice(2);

/** `retryAfter`: the answer's Retry-After, for a server that asked to wait. */
export async function postForm(
  url: string,
  form: Record<string, string>,
  client?: ClientAuth,
): Promise<{ status: number; body: Record<string, unknown>; retryAfter: string | null }> {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
  const fields = { ...form };
  if (client?.method === "client_secret_basic" && client.secret) {
    headers.authorization = `Basic ${Buffer.from(`${formEncoded(client.id)}:${formEncoded(client.secret)}`).toString("base64")}`;
  } else if (client) {
    fields.client_id = client.id;
    if (client.method === "client_secret_post" && client.secret) fields.client_secret = client.secret;
  }
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: new URLSearchParams(fields).toString(),
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await response.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
  }
  return { status: response.status, body, retryAfter: response.headers.get("retry-after") };
}

/** Failures before the connection opened: the request never left, so nothing was presented. */
const NOT_CONNECTED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN", "UND_ERR_CONNECT_TIMEOUT"]);
export function neverSent(error: unknown): boolean {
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
