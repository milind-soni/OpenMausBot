/** The `mcpServer/startupStatus/updated` states that end a server's startup, and the wait for one that reports none of them. */
const SETTLED_STATES = new Set(["ready", "failed", "cancelled", "timeout"]);

/** Codex's own limit for one MCP server's startup (codex-rs `DEFAULT_STARTUP_TIMEOUT`), after which it reports it failed. */
export const MCP_STARTUP_WAIT_MS = 30_000;
const MAX_MCP_STARTUP_WAIT_MS = 2_147_483_647;

/** Older app servers have no startup notifications. Unknown versions retain the bounded wait. */
export function supportsMcpStartup(userAgent: unknown): boolean {
  const match = typeof userAgent === "string" ? userAgent.match(/\/(\d+)\.(\d+)\.(\d+)/) : null;
  if (!match) return true;
  return Number(match[1]) > 0 || Number(match[2]) >= 117;
}

/** Thread-scoped mounts override the process config; otherwise honor disabled effective entries. */
export function enabledMcpMounts(names: readonly string[], config: unknown, scoped: boolean): string[] {
  if (scoped) return [...names];
  const servers = (config as { mcp_servers?: Record<string, { enabled?: boolean }> } | null)?.mcp_servers;
  return names.filter((name) => servers?.[name]?.enabled !== false);
}

/** Largest configured `startup_timeout_sec` across the waited mounts, at least `MCP_STARTUP_WAIT_MS`. */
export function mcpStartupWaitMs(names: readonly string[], config: unknown): number {
  const raw = config && typeof config === "object" ? (config as { mcp_servers?: unknown }).mcp_servers : null;
  const servers = raw && typeof raw === "object" ? (raw as Record<string, { startup_timeout_sec?: unknown }>) : null;
  let waitMs = MCP_STARTUP_WAIT_MS;
  if (!servers) return waitMs;
  for (const name of names) {
    if (!Object.hasOwn(servers, name)) continue;
    const sec = servers[name]?.startup_timeout_sec;
    if (typeof sec === "number" && Number.isFinite(sec) && sec > 0) {
      waitMs = Math.max(waitMs, Math.min(Math.ceil(sec * 1_000), MAX_MCP_STARTUP_WAIT_MS));
    }
  }
  return waitMs;
}

export type McpStartupTracker = {
  /** Records one `mcpServer/startupStatus/updated` params object. */
  record(update: unknown): boolean;
  /** The servers whose startup failed so far, by mount name. */
  failed(): string[];
  /** Whether a server reported an end other than ready, so a new process could still get its tools. */
  incomplete(): boolean;
  /**
   * Waits until every named server reported a settled state or `timeoutMs` passed: true. False when
   * the wait was aborted or the app-server exited first, so the turn must not start.
   */
  settled(names: readonly string[], signal: AbortSignal, timeoutMs?: number): Promise<boolean>;
};

/**
 * Codex starts MCP servers alongside `thread/start` and `thread/resume` and does not wait for them
 * before sampling (codex-cli 0.166.0): a model request built while a server is still starting has
 * none of its tools, and the model reports them as unavailable. Codex reports every configured
 * server's startup since codex-cli 0.117.0, after its reply to the thread request.
 */
export function mcpStartupTracker(appServer: { once(event: "exit", listener: () => void): unknown }, owner?: () => string | null): McpStartupTracker {
  const states = new Map<string, string>();
  const waiters = new Set<() => void>();
  const exited = new AbortController();
  appServer.once("exit", () => exited.abort());
  return {
    record(update) {
      const record = update && typeof update === "object" ? update as { threadId?: unknown; name?: unknown; status?: unknown } : null;
      if (typeof record?.name !== "string" || typeof record.status !== "string") return false;
      // Codex 0.117–0.13x omit threadId and 0.166.0 can report null; only the acknowledged thread can supply readiness.
      const threadId = owner?.();
      if (threadId === null && record.status === "ready") return false;
      if (threadId !== undefined && record.threadId != null && record.threadId !== threadId) return false;
      states.set(record.name, record.status);
      for (const wake of waiters) wake();
      return true;
    },
    failed: () => [...states].flatMap(([name, state]) => (state === "failed" ? [name] : [])),
    incomplete: () => [...states.values()].some((state) => state === "failed" || state === "cancelled"),
    async settled(names, signal, timeoutMs = MCP_STARTUP_WAIT_MS) {
      const stop = AbortSignal.any([signal, exited.signal]);
      const starting = () => names.filter((name) => !SETTLED_STATES.has(states.get(name) ?? ""));
      if (!stop.aborted && starting().length) {
        await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            waiters.delete(check);
            stop.removeEventListener("abort", finish);
            resolve();
          };
          // One app-server stdout chunk can also carry a restart of the same mount.
          const check = () => queueMicrotask(() => {
            if (!starting().length) finish();
          });
          const timer = setTimeout(() => {
            for (const name of starting()) states.set(name, "timeout");
            finish();
          }, timeoutMs);
          timer.unref?.();
          waiters.add(check);
          stop.addEventListener("abort", finish, { once: true });
        });
      }
      return !stop.aborted;
    },
  };
}
