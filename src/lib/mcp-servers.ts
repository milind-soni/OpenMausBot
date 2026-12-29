import { useEffect, useSyncExternalStore } from "react";

import { api } from "@/state/store";

export interface McpServerSummary {
  name: string;
  enabled: boolean;
  /** The bot whose own server this is. */
  bot?: string;
  /** The bots it is off for, because it doesn't start for them. */
  offFor?: string[];
  /** It is off because its address can't be reached. */
  unreachable?: boolean;
  /** Where a remote one is. */
  host?: string;
}

/** The words for a server that is off for some bots. */
export const offForKey = (server: { unreachable?: boolean }) => (server.unreachable ? "mcp.unreachableFor" : "mcp.offFor");

export const serverHost = (url: string): string => (URL.canParse(url) ? new URL(url).host : url);

let cached: { servers: McpServerSummary[] | null; error: boolean } = { servers: null, error: false };
let inflight: Promise<McpServerSummary[]> | null = null;
let generation = 0;
const listeners = new Set<() => void>();
const snapshot = () => cached;
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function updateMcpServers(servers: ReadonlyArray<McpServerSummary & { url?: string }>): void {
  generation += 1;
  inflight = null;
  cached = { servers: servers.map(({ name, enabled, bot, offFor, unreachable, url }) => ({ name, enabled: Boolean(enabled), ...(bot ? { bot } : {}), ...(offFor?.length ? { offFor } : {}), ...(unreachable ? { unreachable } : {}), ...(url ? { host: serverHost(url) } : {}) })), error: false };
  for (const listener of listeners) listener();
}

export function loadMcpServers(force = false): Promise<McpServerSummary[]> {
  if (!force && cached.servers && !cached.error) return Promise.resolve(cached.servers);
  if (!force && inflight) return inflight;
  const requestGeneration = ++generation;
  inflight = api("/api/mcp/servers")
    .then((result) => {
      if (requestGeneration === generation) updateMcpServers(result.servers ?? []);
      return cached.servers ?? [];
    })
    .catch(() => {
      if (requestGeneration === generation) {
        cached = { ...cached, error: true };
        for (const listener of listeners) listener();
      }
      return cached.servers ?? [];
    })
    .finally(() => {
      if (requestGeneration === generation) inflight = null;
    });
  return inflight;
}

const NONE = { servers: [] as McpServerSummary[], error: false };

/** `here` false: for a bot of another place, whose servers are that place's: this computer's are never read for it. */
export function useMcpServers(here = true): { servers: McpServerSummary[] | null; error: boolean; refresh: () => Promise<McpServerSummary[]> } {
  const current = useSyncExternalStore(subscribe, snapshot, snapshot);
  useEffect(() => {
    if (here) void loadMcpServers(true);
  }, [here]);
  return here ? { ...current, refresh: () => loadMcpServers(true) } : { ...NONE, refresh: async () => [] };
}

/** The servers a bot can be given: every bot's, and its own. */
export function mcpServersOfBot(all: McpServerSummary[], botId: string): McpServerSummary[] {
  return all.filter((server) => !server.bot || server.bot === botId);
}

export function mcpServersForBot(all: McpServerSummary[], own: string[] | null | undefined, botId: string): McpServerSummary[] {
  const enabled = mcpServersOfBot(all, botId).filter((server) => server.enabled);
  if (own == null) return enabled;
  return enabled.filter((server) => own.includes(server.name));
}

/** The explicit list after flipping `name`. An absent list means every enabled server, so the first flip starts from those. */
export function mcpSwitch(servers: McpServerSummary[], own: string[] | null | undefined, name: string): string[] {
  const current = own == null ? servers.filter((server) => server.enabled).map((server) => server.name) : own;
  return current.includes(name) ? current.filter((item) => item !== name) : [...current, name];
}
