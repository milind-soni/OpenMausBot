/** The `mcpServer/startupStatus/updated` states that end a server's startup. */
const SETTLED_STATES = new Set(["ready", "failed", "cancelled"]);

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

type McpStartupFailure = { status: "failed" | "cancelled" | "timeout" | "unsupported"; name: string };
type McpStartupReceipt = { status: "ready"; names: readonly string[] } | { status: "aborted" } | McpStartupFailure;

export function mcpStartupError({ status, name }: McpStartupFailure, submitted: boolean) {
  const failure = (reason: string) => submitted ? { message: reason } : { message: `${reason} No prompt was sent.`, unsent: true as const };
  switch (status) {
    case "unsupported": return failure("This version of Codex cannot confirm that its tools are ready. Update Codex and try again.");
    case "timeout": return failure(`Codex timed out waiting for the MCP server "${name}" to start.`);
    case "failed": return failure(`Codex could not start the MCP server "${name}".`);
    case "cancelled": return failure(`Codex cancelled startup of the MCP server "${name}".`);
  }
}

export type McpStartupTracker = {
  /** Records one `mcpServer/startupStatus/updated` params object. */
  record(update: unknown): boolean;
  /** The servers whose startup failed so far, by mount name. */
  failed(): string[];
  /**
   * Waits until every named server reported a settled state or `timeoutMs` passed: true. False when
   * the wait was aborted or the app-server exited first, so the turn must not start.
   */
  settled(names: readonly string[], signal: AbortSignal, timeoutMs?: number): Promise<boolean>;
  readiness(names: readonly string[], signal: AbortSignal, userAgent?: unknown, timeoutMs?: number): Promise<McpStartupReceipt>;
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
  const wait = (names: readonly string[], signal: AbortSignal, timeoutMs: number, until: "settled" | "ready"): Promise<McpStartupReceipt> => {
    const stop = AbortSignal.any([signal, exited.signal]);
    const missing = () => names.find(name => states.get(name) !== "ready");
    const result = (): McpStartupReceipt | undefined => {
      if (stop.aborted) return { status: "aborted" };
      if (until === "settled" && names.some(name => !SETTLED_STATES.has(states.get(name) ?? ""))) return;
      for (const name of names) {
        const status = states.get(name);
        if (status === "failed" || status === "cancelled") return { name, status };
      }
      if (missing() === undefined) return { status: "ready", names };
    };
    const known = result();
    if (known) return Promise.resolve(known);
    return new Promise(resolve => {
      const finish = (receipt: McpStartupReceipt) => {
        clearTimeout(timer);
        waiters.delete(check);
        stop.removeEventListener("abort", check);
        resolve(receipt);
      };
      const check = () => {
        const receipt = result();
        if (!receipt) return;
        if (until === "settled" || receipt.status !== "ready") return finish(receipt);
        // One app-server stdout chunk can also carry a restart of the same mount.
        queueMicrotask(() => {
          if (missing() === undefined) finish(receipt);
        });
      };
      const timer = setTimeout(() => finish(result() ?? { status: "timeout", name: missing()! }), timeoutMs);
      timer.unref?.();
      waiters.add(check);
      stop.addEventListener("abort", check, { once: true });
    });
  };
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
    async settled(names, signal, timeoutMs = MCP_STARTUP_WAIT_MS) {
      await wait(names, signal, timeoutMs, "settled");
      return !signal.aborted && !exited.signal.aborted;
    },
    readiness(names, signal, userAgent, timeoutMs = MCP_STARTUP_WAIT_MS) {
      if (names.length && !supportsMcpStartup(userAgent) && !signal.aborted && !exited.signal.aborted) {
        return Promise.resolve({ status: "unsupported", name: names[0]! });
      }
      return wait(names, signal, timeoutMs, "ready");
    },
  };
}
