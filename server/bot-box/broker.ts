// The credential broker: keys stay in this process, boxes get tokens. A box reaches the broker at a loopback port bridged
// to its unix socket and sends `/b/<token>/<grant>/<path>`; the broker checks the token (random, bound to the bot, the
// conversation and an expiry), strips whatever credential header the client sent, adds the real one, and forwards to a
// FIXED upstream the box cannot choose. A model call, an MCP server with a secret header and a plain API key all ride
// the same shape. Tokens die with the process they were minted for, or when their conversation's turn ends, or at TTL.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Socket } from "node:net";

import { guardedHandler, trimmedHeaderValues, unsendableHeader, unusableCredentialBody } from "./broker-headers.ts";
import { MAX_REFUSABLE_CALL_BYTES, refusedCallAnswer } from "./broker-mcp-refusal.ts";
import { MCP_SSE_POST_PREFIX, McpSseEndpointError, rewriteMcpSseEndpoint } from "./broker-mcp-sse.ts";
import type { McpServerApp } from "../mcp-server-app.ts";

export const BROKER_TOKEN_PREFIX = "omb_t0_";
/** A token minted for a process lives this long at most; the process's exit ends it sooner. */
export const BROKER_PROCESS_TTL_MS = 24 * 60 * 60_000;
/** A grant bound to a conversation (an MCP server's headers) slides this long past the last turn that used it. */
export const BROKER_THREAD_TTL_MS = 24 * 60 * 60_000;
const MAX_TOKENS = 10_000;

/** One thing a token may reach: a fixed upstream, with the real credential headers added by the broker. */
export interface BrokerGrant {
  /** Upstream base URL; the client's path is appended. */
  upstream: string;
  /** Headers the broker adds (the real key); the same names from the client are dropped. */
  headers: Record<string, string>;
  /** On an MCP server's grant for a turn: its name, so a tool call it refuses with HTTP 401 is answered in words (broker-mcp-refusal.ts). */
  mcpServer?: string;
  /** With `mcpServer`: the connected app that refusal points the bot to instead. */
  mcpApp?: McpServerApp;
  /** Legacy SSE transport: its opening event chooses the exact same-origin POST endpoint for that connection. */
  mcpSse?: true;
  /** A grant that answers its requests itself once the token is checked (the github grant, broker-github.ts): it adds
   * its credential per request and checks what is sent. `headers` and `upstream` are then only its description. */
  serve?(request: BrokerServeRequest): void;
}

/** What a grant's own `serve` gets: the request below `/b/<token>/<grant>`, and that prefix (for a Location header). */
export interface BrokerServeRequest {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  query: string;
  prefix: string;
  /** The broker's upstream request function (a test seam), or none for node's own. */
  request?: typeof httpRequest;
}

export interface BrokerToken {
  token: string;
  botId: string | null;
  threadId: string | null;
  expiresAt: number;
  grants: Record<string, BrokerGrant>;
}

interface Stored { hash: Buffer; botId: string | null; threadId: string | null; expiresAt: number; grants: Record<string, BrokerGrant>; bound: "process" | "thread" }

/** Credential headers a client may send; the broker never forwards them. */
/** The header a client sends its token in at `/g/<grant>`, where the token is kept out of the address (git writes the
 * address it fetched from into its own records: merge messages, FETCH_HEAD, error text). */
export const BROKER_TOKEN_HEADER = "x-omb-broker";
const CREDENTIAL_HEADERS = new Set(["authorization", "x-api-key", "x-goog-api-key", "proxy-authorization", "cookie", BROKER_TOKEN_HEADER]);
const HOP_BY_HOP = new Set(["connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade", "proxy-connection", "host"]);
const TOKEN = /^omb_t0_[a-f0-9]{48}$/;
const GRANT = /^[a-z][a-z0-9_-]{0,63}$/;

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

export interface CredentialBrokerOptions {
  socketPath: string;
  now?: () => number;
  /** Test seam: the upstream request function. */
  request?: typeof httpRequest;
}

export interface CredentialBroker {
  socketPath: string;
  /** A token bound to the process that gets it: the caller revokes it when that process exits. */
  mintForProcess(input: { botId?: string | null; threadId?: string | null; grants: Record<string, BrokerGrant>; ttlMs?: number }): BrokerToken;
  /** A token bound to a conversation: it slides on each turn of that conversation and ends with revokeThread or at TTL. */
  mintForThread(input: { botId?: string | null; threadId: string; grants: Record<string, BrokerGrant>; ttlMs?: number }): BrokerToken;
  /** Extends every thread-bound token of the conversation (a turn started). */
  touchThread(threadId: string): void;
  revoke(token: string): void;
  revokeThread(threadId: string): void;
  /** Why a token is refused for `grant`, or the grant. */
  lookup(token: string, grant: string): { ok: true; grant: BrokerGrant; botId: string | null; threadId: string | null } | { ok: false; status: 401 | 403; error: "unknown_token" | "expired_token" | "not_granted" };
  stats(): { tokens: number; forwarded: number; refused: number };
  close(): Promise<void>;
}

export function brokerUrl(port: number, token: string, grant: string): string {
  return `http://127.0.0.1:${port}/b/${token}/${grant}`;
}

/** The address of `grant` with the token in BROKER_TOKEN_HEADER instead of the address. */
export function brokerHeaderUrl(port: number, grant: string): string {
  return `http://127.0.0.1:${port}/g/${grant}`;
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
function sameOrigin(url: URL, upstream: string): boolean {
  try { const configured = new URL(upstream); return url.protocol === configured.protocol && url.origin === configured.origin; } catch { return false; }
}

const hashToken = (token: string) => createHash("sha256").update(token).digest();

export function openCredentialBroker(options: CredentialBrokerOptions): Promise<CredentialBroker> {
  const now = options.now ?? Date.now;
  const tokens = new Map<string, Stored>();
  const stats = { tokens: 0, forwarded: 0, refused: 0 };
  const sockets = new Set<Socket>();
  const sseEndpoints = new WeakMap<BrokerGrant, Map<string, URL>>();
  const sweep = () => {
    const at = now();
    for (const [key, stored] of tokens) if (stored.expiresAt <= at) tokens.delete(key);
  };
  const mint = (bound: "process" | "thread", input: { botId?: string | null; threadId?: string | null; grants: Record<string, BrokerGrant>; ttlMs?: number }): BrokerToken => {
    sweep();
    if (tokens.size >= MAX_TOKENS) throw new Error("The credential broker holds too many tokens.");
    for (const name of Object.keys(input.grants)) if (!GRANT.test(name)) throw new Error(`Not a grant name: ${name.slice(0, 40)}`);
    const token = `${BROKER_TOKEN_PREFIX}${randomBytes(24).toString("hex")}`;
    const expiresAt = now() + (input.ttlMs ?? (bound === "process" ? BROKER_PROCESS_TTL_MS : BROKER_THREAD_TTL_MS));
    const grants = Object.fromEntries(Object.entries(input.grants).map(([name, grant]) => [name, { upstream: grant.upstream, headers: trimmedHeaderValues(grant.headers), ...(grant.mcpServer ? { mcpServer: grant.mcpServer } : {}), ...(grant.mcpApp ? { mcpApp: { ...grant.mcpApp } } : {}), ...(grant.mcpSse ? { mcpSse: true as const } : {}), ...(grant.serve ? { serve: grant.serve } : {}) }]));
    tokens.set(hashToken(token).toString("hex"), { hash: hashToken(token), botId: input.botId ?? null, threadId: input.threadId ?? null, expiresAt, grants, bound });
    return { token, botId: input.botId ?? null, threadId: input.threadId ?? null, expiresAt, grants };
  };
  const lookup: CredentialBroker["lookup"] = (token, grant) => {
    if (!TOKEN.test(token)) { stats.refused += 1; return { ok: false, status: 401, error: "unknown_token" }; }
    const hash = hashToken(token);
    const stored = tokens.get(hash.toString("hex"));
    if (!stored || !timingSafeEqual(stored.hash, hash)) { stats.refused += 1; return { ok: false, status: 401, error: "unknown_token" }; }
    if (stored.expiresAt <= now()) { tokens.delete(hash.toString("hex")); stats.refused += 1; return { ok: false, status: 401, error: "expired_token" }; }
    const found = Object.hasOwn(stored.grants, grant) ? stored.grants[grant] : undefined;
    if (!found) { stats.refused += 1; return { ok: false, status: 403, error: "not_granted" }; }
    return { ok: true, grant: found, botId: stored.botId, threadId: stored.threadId };
  };
  const requestFn = options.request;

  const server: Server = createServer(guardedHandler("credential broker", (req: IncomingMessage, res: ServerResponse) => {
    const refuse = (status: number, error: string) => { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({ error })); req.resume(); };
    const inPath = /^\/b\/([^/]+)\/([^/?]+)(\/[^?]*)?(\?.*)?$/.exec(req.url ?? "");
    const inHeader = inPath ? null : /^\/g\/([^/?]+)(\/[^?]*)?(\?.*)?$/.exec(req.url ?? "");
    if (!inPath && !inHeader) return refuse(404, "not_found");
    const presented = req.headers[BROKER_TOKEN_HEADER];
    const [, token = "", grant = "", path = "", query = ""] = inPath ?? [inHeader![0], typeof presented === "string" ? presented.trim() : "", ...inHeader!.slice(1)];
    const prefix = inPath ? `/b/${token}/${grant}` : `/g/${grant}`;
    const verdict = lookup(token, grant);
    if (!verdict.ok) return refuse(verdict.status, verdict.error);
    if (verdict.grant.serve) {
      stats.forwarded += 1;
      return verdict.grant.serve({ req, res, path, query, prefix, ...(requestFn ? { request: requestFn } : {}) });
    }
    const ssePost = verdict.grant.mcpSse && path.startsWith(MCP_SSE_POST_PREFIX);
    const upstream = ssePost ? sseEndpoints.get(verdict.grant)?.get(path) : upstreamUrl(verdict.grant.upstream, path, query);
    if (ssePost && (!upstream || query || req.method !== "POST")) return refuse(404, "not_found");
    if (!upstream) return refuse(502, "bad_upstream");
    // Security: an announced POST address was checked when it was registered; check again before any header goes on.
    if (ssePost && !sameOrigin(upstream, verdict.grant.upstream)) return refuse(404, "not_found");
    // A saved key Node cannot put in a header (a control character, a character beyond Latin-1) fails this request
    // with words naming it, never the process: the request would throw where it is built.
    const unsendable = unsendableHeader(verdict.grant.headers);
    const unusable = (header: string) => {
      stats.refused += 1;
      res.writeHead(502, { "content-type": "application/json", "cache-control": "no-store" }).end(unusableCredentialBody(verdict.grant.mcpServer ? `the MCP server ${verdict.grant.mcpServer}` : grant, header));
      req.resume();
    };
    if (unsendable) return unusable(unsendable);
    const headers = forwardableHeaders(req.headers);
    for (const [name, value] of Object.entries(verdict.grant.headers)) headers[name.toLowerCase()] = value;
    headers.host = upstream.host;
    const sseOpening = verdict.grant.mcpSse && req.method === "GET" && !path;
    if (sseOpening) headers["accept-encoding"] = "identity";
    const send = requestFn ?? (upstream.protocol === "https:" ? httpsRequest : httpRequest);
    const relay = (answer: IncomingMessage) => {
      const rewrite = sseOpening && answer.statusCode === 200 && answer.headers["content-type"]?.toLowerCase().startsWith("text/event-stream");
      const responseHeaders = relayableHeaders(answer.headers);
      if (rewrite) delete responseHeaders["content-length"];
      try {
        // A rewritten stream sends its head with the checked announcement, so a refused one still answers 502.
        if (!rewrite) res.writeHead(answer.statusCode ?? 502, responseHeaders);
        else for (const [name, value] of Object.entries(responseHeaders)) res.setHeader(name, value);
      } catch { answer.resume(); res.destroy(); return; }
      if (rewrite) {
        let endpoints = sseEndpoints.get(verdict.grant);
        if (!endpoints) { endpoints = new Map(); sseEndpoints.set(verdict.grant, endpoints); }
        let registered: string | undefined;
        const rewritten = rewriteMcpSseEndpoint(upstream, (endpoint) => {
          registered = `${MCP_SSE_POST_PREFIX}${randomBytes(16).toString("hex")}`;
          endpoints.set(registered, endpoint);
          return `${prefix}${registered}`;
        });
        res.once("close", () => { if (registered) endpoints.delete(registered); rewritten.destroy(); answer.destroy(); });
        rewritten.once("error", (error) => {
          answer.destroy();
          if (!(error instanceof McpSseEndpointError) || res.headersSent) { res.destroy(); return; }
          stats.refused += 1;
          console.warn(`credential broker: refused the MCP server ${verdict.grant.mcpServer ?? grant}: ${error.message}`);
          for (const name of res.getHeaderNames()) res.removeHeader(name);
          res.writeHead(502, { "content-type": "application/json", "cache-control": "no-store" })
            .end(JSON.stringify({ error: "mcp_sse_endpoint_refused", message: error.message }));
        });
        answer.once("error", () => { rewritten.destroy(); res.destroy(); });
        answer.pipe(rewritten).pipe(res);
        return;
      }
      answer.pipe(res);
    };
    // Legacy SSE clients read RPC replies on the GET stream and discard successful POST response bodies.
    const mcpServer = req.method === "POST" && !ssePost ? verdict.grant.mcpServer : undefined;
    const sent: Buffer[] = [];
    let sentBytes = 0;
    if (mcpServer) req.on("data", (chunk: Buffer) => { sentBytes += chunk.length; if (sentBytes <= MAX_REFUSABLE_CALL_BYTES) sent.push(chunk); });
    let forwarded: ReturnType<typeof httpRequest>;
    try {
      forwarded = send({ protocol: upstream.protocol, host: upstream.hostname, port: upstream.port || (upstream.protocol === "https:" ? 443 : 80), method: req.method, path: `${upstream.pathname}${upstream.search}`, headers }, (answer) => {
        if (!mcpServer || answer.statusCode !== 401) return relay(answer);
        const decide = () => {
          const sentCredentials = Object.values(verdict.grant.headers).some((value) => value !== "");
          const refusal = sentBytes <= MAX_REFUSABLE_CALL_BYTES ? refusedCallAnswer(mcpServer, sentCredentials, Buffer.concat(sent).toString("utf8"), verdict.grant.mcpApp) : null;
          if (refusal === null) return relay(answer);
          answer.resume();
          res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(refusal);
        };
        if (req.readableEnded) decide(); else req.once("end", decide);
      });
    } catch {
      return unusable(unsendableHeader(headers) ?? "a header");
    }
    stats.forwarded += 1;
    forwarded.on("error", () => { if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: "upstream_unreachable" })); else res.destroy(); });
    req.pipe(forwarded);
    res.on("close", () => forwarded.destroy());
  }));
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  // Node removes its own error listener from a socket it hands to `upgrade`.
  server.on("upgrade", (_req, socket) => { stats.refused += 1; socket.on("error", () => socket.destroy()); socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); });

  return new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(options.socketPath, () => {
      server.off("error", fail);
      server.on("error", () => {});
      done({
        socketPath: options.socketPath,
        mintForProcess: (input) => { const minted = mint("process", input); stats.tokens = tokens.size; return minted; },
        mintForThread: (input) => { const minted = mint("thread", input); stats.tokens = tokens.size; return minted; },
        touchThread(threadId) {
          const at = now();
          for (const stored of tokens.values()) if (stored.bound === "thread" && stored.threadId === threadId) stored.expiresAt = Math.max(stored.expiresAt, at + BROKER_THREAD_TTL_MS);
        },
        revoke(token) { tokens.delete(hashToken(token).toString("hex")); stats.tokens = tokens.size; },
        revokeThread(threadId) {
          for (const [key, stored] of tokens) if (stored.bound === "thread" && stored.threadId === threadId) tokens.delete(key);
          stats.tokens = tokens.size;
        },
        lookup,
        stats: () => { sweep(); stats.tokens = tokens.size; return { ...stats }; },
        close: () => new Promise<void>((closed) => { for (const socket of sockets) socket.destroy(); server.close(() => closed()); }),
      });
    });
  });
}
