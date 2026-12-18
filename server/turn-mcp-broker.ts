// A server-side broker for URL MCP servers reached by an engine outside this server (a Boat or other cloud computer):
// the engine gets a server-reachable URL with no upstream headers, while the real headers stay in the turn's grants.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { isDeepStrictEqual } from "node:util";

import type { BrokerGrant } from "./bot-box/broker.ts";
import { guardedHandler, trimmedHeaderValues } from "./bot-box/broker-headers.ts";
import { serveBrokerGrant } from "./bot-box/broker-serve.ts";
import type { McpServerSpec } from "./contracts.ts";
import { remoteMcpSpec } from "./mcp-http.ts";
import type { McpServerApp } from "./mcp-server-app.ts";
import { PASS } from "./routes/pass.ts";

export const TURN_MCP_BROKER_PATH = "/api/internal/turn-mcp";
export const TURN_MCP_TOKEN_PREFIX = "omb_tm_";
export const TURN_MCP_TTL_MS = 24 * 60 * 60_000;
const TOKEN_PATTERN = /^omb_tm_[a-f0-9]{48}$/;
const GRANT_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const MAX_CONVERSATIONS = 10_000;

export interface TurnMcpBrokerTurn {
  botId: string;
  threadId: string;
}

export interface TurnMcpBrokerOptions {
  /** Base origin a remote engine reaches this server at, e.g. https://cloud.example.com. */
  origin?: string;
  /** Path prefix before `/<token>/<grant>`; default TURN_MCP_BROKER_PATH. */
  pathPrefix?: string;
  /** How long a conversation's token lives after its last mount. */
  ttlMs?: number;
  maxConversations?: number;
  now?: () => number;
  request?: typeof httpRequest;
  log?: (line: string) => void;
}

export interface TurnMcpMountOptions {
  origin?: string;
  appFor?: (name: string, url: string) => McpServerApp | null;
  ttlMs?: number;
}

export interface MountedTurnMcp {
  servers: Record<string, McpServerSpec>;
  token: string | null;
  origin: string;
  expiresAt: number | null;
  revoke(): void;
}

export type TurnMcpRouteContext = {
  req: IncomingMessage;
  res: ServerResponse;
  path?: string;
  url?: URL;
  method?: string;
};

interface RememberedTurn {
  token: string;
  hashHex: string;
  fingerprint: string;
  expiresAt: number;
  names: string[];
}

interface StoredTurn {
  hash: Buffer;
  botId: string;
  threadId: string;
  expiresAt: number;
  grants: Record<string, BrokerGrant>;
}

function conversationKey(turn: TurnMcpBrokerTurn): string {
  return `${turn.botId}\u0000${turn.threadId}`;
}

function validTurn(turn: TurnMcpBrokerTurn): boolean {
  return Boolean(turn) && typeof turn.botId === "string" && typeof turn.threadId === "string"
    && turn.botId.length > 0 && turn.threadId.length > 0 && turn.botId.length <= 128 && turn.threadId.length <= 128;
}

function normalizeOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("The turn MCP broker origin must be an absolute URL.");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("The turn MCP broker origin must not include credentials, a query, or a fragment.");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("The turn MCP broker must use HTTPS or loopback HTTP.");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

function normalizePrefix(value: string): string {
  const trimmed = value.replace(/\/+$/, "");
  if (!/^\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(trimmed)) {
    throw new Error("The turn MCP broker path must be a plain absolute path.");
  }
  return trimmed;
}

function turnGrantName(name: string, used: Set<string>): string {
  const base = `mcp-${name.toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 48)}`;
  if (!used.has(base) && GRANT_NAME_PATTERN.test(base)) {
    used.add(base);
    return base;
  }
  for (let round = 0; ; round += 1) {
    const suffix = createHash("sha256").update(name).update(`\0${round}`).digest("hex").slice(0, 12);
    const candidate = `${base.slice(0, 51)}-${suffix}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}

function refuse(res: ServerResponse, req: IncomingMessage, status: number, error: string): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({ error }));
  req.resume();
}

function grantStructure(grant: BrokerGrant): unknown {
  return {
    upstream: grant.upstream,
    ...(grant.mcpServer ? { mcpServer: grant.mcpServer } : {}),
    ...(grant.mcpApp ? { mcpApp: grant.mcpApp } : {}),
    ...(grant.mcpSse ? { mcpSse: true as const } : {}),
  };
}

function serverView(entry: unknown): unknown {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
  const { resultBudget: _ignored, ...rest } = entry as Record<string, unknown>;
  return rest;
}

export function createTurnMcpBroker(options: TurnMcpBrokerOptions = {}) {
  const now = options.now ?? Date.now;
  const defaultTtlMs = Math.max(1, Math.floor(options.ttlMs ?? TURN_MCP_TTL_MS));
  const maxConversations = Math.max(1, Math.floor(options.maxConversations ?? MAX_CONVERSATIONS));
  const pathPrefix = normalizePrefix(options.pathPrefix ?? TURN_MCP_BROKER_PATH);
  const defaultOrigin = options.origin === undefined ? null : normalizeOrigin(options.origin);
  const log = options.log ?? (() => {});
  const remembered = new Map<string, RememberedTurn>();
  const stored = new Map<string, StoredTurn>();
  const sseEndpoints = new WeakMap<BrokerGrant, Map<string, URL>>();
  const counters = { forwarded: 0, refused: 0 };

  const erase = (key: string): void => {
    const held = remembered.get(key);
    if (!held) return;
    remembered.delete(key);
    stored.delete(held.hashHex);
  };

  const sweep = (): void => {
    const at = now();
    for (const [key, held] of remembered) if (held.expiresAt <= at) erase(key);
  };

  const remember = (key: string, held: RememberedTurn): void => {
    remembered.delete(key);
    remembered.set(key, held);
    while (remembered.size > maxConversations) {
      const oldest = remembered.keys().next().value;
      if (oldest === undefined) break;
      erase(oldest);
    }
  };

  return {
    pathPrefix,
    origin: defaultOrigin,

    mount(custom: Record<string, McpServerSpec>, turn: TurnMcpBrokerTurn, mount: TurnMcpMountOptions = {}): MountedTurnMcp {
      if (!validTurn(turn)) throw new Error("A turn MCP broker mount needs a bot and conversation id.");
      const requestedOrigin = mount.origin ?? defaultOrigin;
      if (!requestedOrigin) throw new Error("The turn MCP broker needs an origin the remote engine can reach.");
      const origin = normalizeOrigin(requestedOrigin);
      const ttlMs = Math.max(1, Math.floor(mount.ttlMs ?? defaultTtlMs));
      const key = conversationKey(turn);
      const used = new Set<string>();
      const grants: Record<string, BrokerGrant> = {};
      const brokered: Array<{ name: string; grantName: string; remote: NonNullable<ReturnType<typeof remoteMcpSpec>> }> = [];
      const out: Record<string, McpServerSpec> = {};
      for (const [name, server] of Object.entries(custom)) {
        if (!("url" in server)) {
          out[name] = server;
          continue;
        }
        const remote = remoteMcpSpec(server);
        if (!remote) throw new Error(`MCP server "${name}" has an invalid URL configuration.`);
        const grantName = turnGrantName(name, used);
        const hasHeaders = Object.values(remote.headers).some((value) => value !== "");
        const app = hasHeaders ? null : mount.appFor?.(name, remote.url) ?? null;
        grants[grantName] = {
          upstream: remote.url,
          headers: trimmedHeaderValues({ ...remote.headers }),
          mcpServer: name,
          ...(app ? { mcpApp: { ...app } } : {}),
          ...(remote.type === "sse" ? { mcpSse: true as const } : {}),
        };
        brokered.push({ name, grantName, remote });
      }
      if (!brokered.length) {
        erase(key);
        return { servers: custom, token: null, origin, expiresAt: null, revoke: () => {} };
      }
      const fingerprint = createHash("sha256")
        .update(JSON.stringify({
          origin,
          pathPrefix,
          grants: Object.entries(grants).sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, grant]) => [name, grantStructure(grant)]),
        }))
        .digest("hex");
      const at = now();
      sweep();
      const known = remembered.get(key);
      let token: string;
      let expiresAt: number;
      if (known && known.fingerprint === fingerprint && known.expiresAt > at && stored.has(known.hashHex)) {
        token = known.token;
        expiresAt = at + ttlMs;
        const storedTurn = stored.get(known.hashHex)!;
        for (const [name, grant] of Object.entries(grants)) {
          const current = storedTurn.grants[name];
          if (current) current.headers = trimmedHeaderValues(grant.headers);
        }
        storedTurn.expiresAt = expiresAt;
        remember(key, { ...known, expiresAt, names: brokered.map(({ name }) => name) });
      } else {
        erase(key);
        token = `${TURN_MCP_TOKEN_PREFIX}${randomBytes(24).toString("hex")}`;
        const hash = createHash("sha256").update(token).digest();
        const hashHex = hash.toString("hex");
        expiresAt = at + ttlMs;
        stored.set(hashHex, { hash, botId: turn.botId, threadId: turn.threadId, expiresAt, grants });
        remember(key, { token, hashHex, fingerprint, expiresAt, names: brokered.map(({ name }) => name) });
      }
      for (const { name, grantName, remote } of brokered) {
        out[name] = {
          ...custom[name],
          type: remote.type,
          url: `${origin}${pathPrefix}/${token}/${grantName}`,
          headers: {},
        } as McpServerSpec;
      }
      return {
        servers: out,
        token,
        origin,
        expiresAt,
        revoke: () => {
          if (remembered.get(key)?.token === token) erase(key);
        },
      };
    },

    revoke(turn: TurnMcpBrokerTurn): void {
      if (validTurn(turn)) erase(conversationKey(turn));
    },

    revokeAll(): void {
      remembered.clear();
      stored.clear();
    },

    retry(turn: TurnMcpBrokerTurn, failed: readonly string[]): string[] {
      const held = remembered.get(conversationKey(turn));
      const retried = held ? failed.filter((name) => held.names.includes(name)) : [];
      if (retried.length && held) held.fingerprint = "";
      return retried;
    },

    revokeChangedServers(before: unknown, after: unknown): void {
      if (isDeepStrictEqual(before, after)) return;
      const old = before && typeof before === "object" && !Array.isArray(before) ? before as Record<string, unknown> : undefined;
      const next = after && typeof after === "object" && !Array.isArray(after) ? after as Record<string, unknown> : undefined;
      for (const [key, held] of remembered) {
        if (held.names.some((name) => !isDeepStrictEqual(serverView(old?.[name]), serverView(next?.[name])))) erase(key);
      }
    },

    stats(): { tokens: number; forwarded: number; refused: number } {
      sweep();
      return { tokens: stored.size, ...counters };
    },

    async route(ctx: TurnMcpRouteContext): Promise<typeof PASS | void> {
      const rawUrl = ctx.req.url ?? "";
      const pathname = ctx.path ?? ctx.url?.pathname ?? rawUrl.split("?", 1)[0]!;
      if (pathname !== pathPrefix && !pathname.startsWith(`${pathPrefix}/`)) return PASS;
      const queryAt = rawUrl.indexOf("?");
      const query = ctx.url?.search ?? (queryAt >= 0 ? rawUrl.slice(queryAt) : "");
      const relative = pathname.slice(pathPrefix.length);
      const match = /^\/([^/]+)\/([^/]+)(\/.*)?$/.exec(relative);
      if (!match) {
        refuse(ctx.res, ctx.req, 404, "not_found");
        return;
      }
      const [, token = "", grantName = "", suffix = ""] = match;
      if (!TOKEN_PATTERN.test(token)) {
        refuse(ctx.res, ctx.req, 401, "unknown_token");
        return;
      }
      const hash = createHash("sha256").update(token).digest();
      const hashHex = hash.toString("hex");
      const entry = stored.get(hashHex);
      if (!entry || !timingSafeEqual(entry.hash, hash)) {
        refuse(ctx.res, ctx.req, 401, "unknown_token");
        return;
      }
      if (entry.expiresAt <= now()) {
        stored.delete(hashHex);
        for (const [key, held] of remembered) if (held.hashHex === hashHex) remembered.delete(key);
        refuse(ctx.res, ctx.req, 401, "expired_token");
        return;
      }
      const grant = Object.hasOwn(entry.grants, grantName) ? entry.grants[grantName] : undefined;
      if (!grant) {
        refuse(ctx.res, ctx.req, 403, "not_granted");
        return;
      }
      const handler = guardedHandler("turn MCP broker", (req, res) => {
        serveBrokerGrant({
          req,
          res,
          grant,
          grantName,
          path: suffix,
          query,
          prefix: `${pathPrefix}/${token}/${grantName}`,
          sseEndpoints,
          ...(options.request ? { request: options.request } : {}),
          onForwarded: () => { counters.forwarded += 1; },
          onRefused: () => { counters.refused += 1; },
          log: (line) => log(`turn MCP broker: ${line}`),
        });
      }, (line) => log(`turn MCP broker: ${line}`));
      handler(ctx.req, ctx.res);
    },
  };
}

export type TurnMcpBroker = ReturnType<typeof createTurnMcpBroker>;
