// The credential broker: keys stay in this process, boxes get tokens. A box reaches the broker at a loopback port bridged
// to its unix socket and sends `/b/<token>/<grant>/<path>`; the broker checks the token (random, bound to the bot, the
// conversation and an expiry), strips whatever credential header the client sent, adds the real one, and forwards to a
// FIXED upstream the box cannot choose. A model call, an MCP server with a secret header and a plain API key all ride
// the same shape. Tokens die with the process they were minted for, or when their conversation's turn ends, or at TTL.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";

import { guardedHandler, trimmedHeaderValues } from "./broker-headers.ts";
import { BROKER_TOKEN_HEADER } from "./broker-shared.ts";
import { serveBrokerGrant } from "./broker-serve.ts";
import type { McpServerApp } from "../mcp-server-app.ts";

export { BROKER_TOKEN_HEADER, forwardableHeaders, relayableHeaders, upstreamUrl } from "./broker-shared.ts";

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

const TOKEN = /^omb_t0_[a-f0-9]{48}$/;
const GRANT = /^[a-z][a-z0-9_-]{0,63}$/;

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
  /** Replaces the credentials of a conversation's existing grants without changing its token or addresses. */
  updateThreadGrants(input: { botId?: string | null; threadId: string; grants: Record<string, BrokerGrant> }): boolean;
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

const hashToken = (token: string) => createHash("sha256").update(token).digest();
const cleanGrant = (grant: BrokerGrant): BrokerGrant => ({
  upstream: grant.upstream,
  headers: trimmedHeaderValues(grant.headers),
  ...(grant.mcpServer ? { mcpServer: grant.mcpServer } : {}),
  ...(grant.mcpApp ? { mcpApp: { ...grant.mcpApp } } : {}),
  ...(grant.mcpSse ? { mcpSse: true as const } : {}),
  ...(grant.serve ? { serve: grant.serve } : {}),
});

export function openCredentialBroker(options: CredentialBrokerOptions): Promise<CredentialBroker> {
  const now = options.now ?? Date.now;
  const tokens = new Map<string, Stored>();
  const stats = { tokens: 0, forwarded: 0, refused: 0 };
  const sockets = new Set<Socket>();
  const sseEndpoints = new WeakMap<BrokerGrant, Map<string, URL>>();
  const endpointsOf = (grant: BrokerGrant): Map<string, URL> => {
    const held = sseEndpoints.get(grant) ?? new Map<string, URL>();
    sseEndpoints.set(grant, held);
    return held;
  };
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
    const grants = Object.fromEntries(Object.entries(input.grants).map(([name, grant]) => [name, cleanGrant(grant)]));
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
    serveBrokerGrant({
      req, res, grant: verdict.grant, grantName: grant, path, query, prefix, sseEndpoints: endpointsOf(verdict.grant),
      ...(requestFn ? { request: requestFn } : {}),
      onForwarded: () => { stats.forwarded += 1; },
      onRefused: () => { stats.refused += 1; },
      log: (line) => console.warn(`credential broker: ${line}`),
    });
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
        updateThreadGrants(input) {
          const at = now();
          const botId = input.botId ?? null;
          for (const stored of tokens.values()) {
            if (stored.bound !== "thread" || stored.threadId !== input.threadId || stored.botId !== botId || stored.expiresAt <= at) continue;
            for (const [name, grant] of Object.entries(input.grants)) {
              const current = stored.grants[name];
              if (current) current.headers = trimmedHeaderValues(grant.headers);
            }
            return true;
          }
          return false;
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
