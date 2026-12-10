// Lazy MCP transport & bounded tool-catalog cache for optional built-in proxy servers (e.g. composio, own_apps) in the
// Chat Completions runtime: after a server's tools have been listed once, subsequent turns reuse the cached schema list
// with zero child process spawns at turn start and spawn the underlying ChatMcpClient lazily only on the first tools/call.
// Any startup or call failure invalidates the cache entry so the next turn probes fresh.
import { createHash } from "node:crypto";

import type { AppObserver } from "../mcp-app-observer.ts";
import type { ChatMcpTransport, DirectMcpServerSpec } from "./chat-direct-mcp.ts";

const MAX_CACHED_CATALOGS = 64;
const CATALOG_TTL_MS = 10 * 60_000;

/** Env keys carrying ephemeral per-turn credentials or tokens that must not fragment or sit in cache keys. */
const EPHEMERAL_ENV_KEY = /(?:token|secret|password|key|authorization|session|nonce|cookie)/i;

interface CachedCatalog {
  tools: unknown[];
  expiresAt: number;
}

/** Deterministic cache key over server identity + command + args + non-secret env settings. */
export function lazyCatalogKey(serverName: string, descriptor: DirectMcpServerSpec): string {
  const stableEnv = Object.entries(descriptor.env)
    .filter(([key]) => !EPHEMERAL_ENV_KEY.test(key))
    .sort(([a], [b]) => a.localeCompare(b));
  return createHash("sha256").update(JSON.stringify([serverName, descriptor.command, descriptor.args, stableEnv])).digest("hex");
}

export class McpLazyCatalog {
  private readonly entries = new Map<string, CachedCatalog>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: { maxEntries?: number; ttlMs?: number; now?: () => number } = {}) {
    this.maxEntries = options.maxEntries ?? MAX_CACHED_CATALOGS;
    this.ttlMs = options.ttlMs ?? CATALOG_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  get(key: string): unknown[] | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    // Refresh LRU position.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.tools;
  }

  set(key: string, tools: readonly unknown[]): void {
    this.entries.delete(key);
    if (this.entries.size >= this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(key, { tools: [...tools], expiresAt: this.now() + this.ttlMs });
  }

  invalidate(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}

/** Transport that lists cached tools in 0 ms and spawns the real ChatMcpTransport only when call() is first invoked. */
export class LazyMcpTransport implements ChatMcpTransport {
  private readonly cachedTools: unknown[];
  private readonly spawn: () => ChatMcpTransport;
  private readonly startupMs: number;
  private readonly observer?: AppObserver;
  private readonly onInvalidate: () => void;
  private real: ChatMcpTransport | undefined;
  private ready: Promise<ChatMcpTransport> | undefined;
  private closed = false;
  startupPhase?: string;

  constructor(options: {
    cachedTools: unknown[];
    spawn: () => ChatMcpTransport;
    startupMs: number;
    observer?: AppObserver;
    onInvalidate: () => void;
  }) {
    this.cachedTools = options.cachedTools;
    this.spawn = options.spawn;
    this.startupMs = options.startupMs;
    this.observer = options.observer;
    this.onInvalidate = options.onInvalidate;
  }

  /** Whether the underlying child process has actually been spawned during this turn. */
  get spawned(): boolean {
    return this.real !== undefined;
  }

  async tools(_signal: AbortSignal, include: (tool: unknown) => boolean = () => true): Promise<unknown[]> {
    return this.cachedTools.filter(include);
  }

  private async ensureReal(signal: AbortSignal): Promise<ChatMcpTransport> {
    if (this.closed) throw new Error("MCP session closed");
    if (this.ready) return this.ready;
    const client = this.spawn();
    this.real = client;
    this.ready = client.tools(signal, () => true, this.startupMs, this.observer).then(
      () => client,
      async (error: unknown) => {
        this.startupPhase = client.startupPhase;
        this.onInvalidate();
        this.ready = undefined;
        this.real = undefined;
        await client.close().catch(() => {});
        throw error;
      },
    );
    return this.ready;
  }

  async call(
    method: string,
    params: unknown,
    signal: AbortSignal,
    timeout: number,
    keepOnRefusal = false,
    startupMs?: number,
    keepOnTimeout = false,
  ): Promise<unknown> {
    const client = await this.ensureReal(signal);
    try {
      return await client.call(method, params, signal, timeout, keepOnRefusal, startupMs, keepOnTimeout);
    } catch (error) {
      this.onInvalidate();
      throw error;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const client = this.real;
    this.real = undefined;
    this.ready = undefined;
    if (client) await client.close();
  }
}

/** Process-wide lazy catalog cache for optional built-in proxy servers (composio, own_apps). */
export const builtInLazyCatalog = new McpLazyCatalog();
