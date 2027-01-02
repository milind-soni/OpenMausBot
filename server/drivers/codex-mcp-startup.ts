import { OWN_APPS_SERVER } from "../../shared/own-apps.ts";

/** The `mcpServer/startupStatus/updated` states that end a server's startup, and the wait for one that reports none of them. */
const SETTLED_STATES = new Set(["ready", "failed", "cancelled", "timeout"]);

/** Codex's own limit for one MCP server's startup (codex-rs `DEFAULT_STARTUP_TIMEOUT`), after which it reports it failed. */
export const MCP_STARTUP_WAIT_MS = 30_000;
const MAX_MCP_STARTUP_WAIT_MS = 2_147_483_647;

/** How long a server that used up its whole wait is waited for again, and after which time a kept process that lacks it
 * makes room for a new one. */
const LATE_WAIT_MS = 1_000;
export const LATE_RETRY_MS = 60_000;

/** Codex reports its own startup limit as a plain failure: one that took this long counts as a used-up wait. */
const LATE_FAILURE_MS = 5_000;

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

type StartupRecord = { threadId?: unknown; name: string; status: string };

export type McpStartupTracker = {
  /** Records one `mcpServer/startupStatus/updated` params object. */
  record(update: unknown): boolean;
  /** The servers whose startup failed so far, by mount name. */
  failed(): string[];
  /** Whether a new process should try for tools this one was asked for and lacks: a server failed or was cancelled, or its
   * wait ran out LATE_RETRY_MS ago. */
  outdated(): boolean;
  /** Which of `names` are not ready, and which of those used up their wait. */
  missing(names: readonly string[]): { all: string[]; late: string[] };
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
  const wanted = new Set<string>();
  const failures = new Set<string>();
  const startedAt = new Map<string, number>();
  const lateAt = new Map<string, number>();
  const late = (name: string) => {
    states.set(name, "timeout");
    lateAt.set(name, Date.now());
  };
  const exited = new AbortController();
  appServer.once("exit", () => exited.abort());
  const early: StartupRecord[] = [];
  const apply = ({ threadId, name, status }: StartupRecord): boolean => {
    const own = owner?.();
    // Codex 0.117–0.13x omit threadId and 0.166.0 can report null; only the acknowledged thread can supply readiness.
    if (own === null && status === "ready") return false;
    if (own !== undefined && threadId != null && threadId !== own) return false;
    if (status === "failed") failures.add(name);
    else failures.delete(name);
    const ended = status === "failed" || status === "cancelled";
    if (ended && states.get(name) === "timeout") return true;
    if (status === "starting") startedAt.set(name, Date.now());
    if (ended && states.get(name) === "starting" && Date.now() - startedAt.get(name)! >= LATE_FAILURE_MS) late(name);
    else states.set(name, status);
    for (const wake of waiters) wake();
    return true;
  };
  return {
    record(update) {
      const record = update && typeof update === "object" ? update as StartupRecord : null;
      if (typeof record?.name !== "string" || typeof record.status !== "string") return false;
      // A server that settles at once is reported before the reply that names a resumed thread (codex-cli 0.180.0).
      if (owner?.() === null) {
        if (record.threadId == null) return apply(record);
        early.push(record);
        return false;
      }
      early.splice(0).forEach(apply);
      return apply(record);
    },
    failed: () => [...failures],
    outdated: () => [...wanted].some((name) => {
      const state = states.get(name);
      return state === "failed" || state === "cancelled" || (state === "timeout" && Date.now() - lateAt.get(name)! >= LATE_RETRY_MS);
    }),
    missing(names) {
      const all = names.filter((name) => states.get(name) !== "ready");
      return { all, late: all.filter((name) => states.get(name) === "timeout") };
    },
    async settled(names, signal, timeoutMs = MCP_STARTUP_WAIT_MS) {
      if (owner?.() !== null) early.splice(0).forEach(apply);
      for (const name of names) wanted.add(name);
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
            starting().forEach(late);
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

/** `news`: missing and not yet said in the conversation. `untold`: missing and not yet said to the model in this session;
 * call `told` once it accepted a turn that says so. */
export type MissingMcpTools = { news: string[]; untold: string[]; told(): void };

/** What each conversation's tools are missing, so that a server that never answers costs its whole wait once and a
 * missing tool is news once. */
export function missingMcpTools() {
  const known = new Map<string, { all: string[]; late: string[] }>();
  const toldIn = new Map<string, { session: string; names: string[] }>();
  return {
    /** Waits for `names`. Null when the turn must not start. */
    async wait(threadId: string, session: string, tracker: McpStartupTracker, names: readonly string[], signal: AbortSignal, timeoutMs: number): Promise<MissingMcpTools | null> {
      const before = known.get(threadId) ?? { all: [], late: [] };
      const late = (name: string) => before.late.includes(name);
      const settled = await Promise.all([
        tracker.settled(names.filter((name) => !late(name)), signal, timeoutMs),
        tracker.settled(names.filter(late), signal, LATE_WAIT_MS),
      ]);
      if (settled.includes(false)) return null;
      const now = tracker.missing(names);
      if (now.all.length) known.set(threadId, now);
      else known.delete(threadId);
      const told = toldIn.get(threadId);
      const heard = told?.session === session ? told.names : [];
      return {
        news: now.all.filter((name) => !before.all.includes(name)),
        untold: now.all.filter((name) => !heard.includes(name)),
        told: () => void (now.all.length ? toldIn.set(threadId, { session, names: now.all }) : toldIn.delete(threadId)),
      };
    },
  };
}

const OWN_TOOLS: Record<string, string> = {
  agents: "team tools", openmausbot_connectors: "connected apps", [`openmausbot_${OWN_APPS_SERVER}`]: "your own connected apps",
  openmausbot_phone: "phone", icloudcalendar: "iCloud calendar",
};

/** The line in the chat and the one for the model. `named`: the person's own servers, by mount name. */
export function missingToolLines({ news, untold }: Pick<MissingMcpTools, "news" | "untold">, named: ReadonlyMap<string, string>): { person: string | null; model: string | null } {
  const list = (mounts: readonly string[]) => mounts.map((mount) => named.get(mount) ?? OWN_TOOLS[mount] ?? mount).join(", ");
  return {
    person: news.length ? `Some tools didn't connect: ${list(news)}. This bot answers without them for now and tries them again later.` : null,
    model: untold.length ? `[These tools are set up for you but didn't connect, so you don't have them right now: ${list(untold)}. They are tried again later. If you need one, say that it isn't connected.]` : null,
  };
}
