import type { IncomingMessage } from "node:http";

/** The header a client sends its token in at `/g/<grant>`, where the token is kept out of the address (git writes the
 * address it fetched from into its own records: merge messages, FETCH_HEAD, error text). */
export const BROKER_TOKEN_HEADER = "x-omb-broker";
const CREDENTIAL_HEADERS = new Set(["authorization", "x-api-key", "x-goog-api-key", "proxy-authorization", "cookie", BROKER_TOKEN_HEADER]);
const HOP_BY_HOP = new Set(["connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade", "proxy-connection", "host"]);

/** A client's request headers as the broker forwards them: no hop-by-hop header and no credential the client sent. */
export function forwardableHeaders(headers: IncomingMessage["headers"]): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) if (value !== undefined && !HOP_BY_HOP.has(name) && !CREDENTIAL_HEADERS.has(name)) out[name] = value;
  return out;
}

/** An upstream's answer headers as the broker relays them: no hop-by-hop header. */
export function relayableHeaders(headers: IncomingMessage["headers"]): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) if (value !== undefined && !HOP_BY_HOP.has(name)) out[name] = value;
  return out;
}

/** Where a request for `/b/<token>/<grant><path><query>` goes: the grant's upstream exactly as it was given when the
 * client asks for the grant itself (an MCP server at `/mcp` is not one at `/mcp/`: a Cloudflare Worker answers that 404),
 * the client's path below it otherwise, and the client's query beside the upstream's own. */
export function upstreamUrl(upstream: string, path: string, query: string): URL | null {
  let url: URL;
  try { url = new URL(upstream); } catch { return null; }
  const base = url.pathname.replace(/\/+$/, "");
  if (path) {
    url.pathname = `${base}${path}`;
    // Security: assigning a pathname resolves `.` and `..` (and their `%2e` spellings), so without this a client
    // path climbs out of the grant's own prefix and reaches a sibling endpoint on the same host, carrying the
    // grant's credential. A grant names one upstream, not a host.
    if (url.pathname !== base && !url.pathname.startsWith(`${base}/`)) return null;
  }
  if (query.length > 1) url.search = url.search ? `${url.search}&${query.slice(1)}` : query;
  return url;
}

/** Same scheme, host and port as the grant's configured upstream. */
export function sameOrigin(url: URL, upstream: string): boolean {
  try { const configured = new URL(upstream); return url.protocol === configured.protocol && url.origin === configured.origin; } catch { return false; }
}
