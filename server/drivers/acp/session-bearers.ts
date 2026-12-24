import { agentsBearerOf, type AcpMcpServer } from "../turn-mcp.ts";

/** Each thread's last native session and the app (agents) bearer it was opened under, for an engine whose resumed
 * session keeps the bearer it was opened with (`freshSessionOnBearerChange`). Disabled, it never reports a change. */
export function sessionBearers(enabled: boolean) {
  const held = new Map<string, { sessionId: string; bearer: string | null }>();
  return {
    /** Whether resuming `cursor` would carry an older bearer than this turn's servers. */
    changed(threadId: string, cursor: string | null, servers: AcpMcpServer[]): boolean {
      const last = enabled ? held.get(threadId) : undefined;
      return last !== undefined && last.sessionId === cursor && last.bearer !== agentsBearerOf(servers);
    },
    opened(threadId: string, sessionId: string, servers: AcpMcpServer[]): void {
      if (enabled) held.set(threadId, { sessionId, bearer: agentsBearerOf(servers) });
    },
  };
}
