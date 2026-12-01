import { useEffect, useSyncExternalStore } from "react";

import { mcpPickerToggle, mcpPickerUseAll, mcpServerOnForBot, type McpBotSelection, type McpPickerPatch } from "../../shared/mcp-bot-access";
import { api } from "@/state/store";

export interface McpServerSummary {
  name: string;
  enabled: boolean;
  /** The bot whose own server this is. */
  bot?: string;
  /** Selected-only: a bot on every server reaches it only when picked for it. */
  optIn?: boolean;
  /** The bots it is off for, because it doesn't start for them. */
  offFor?: string[];
}

let cached: { servers: McpServerSummary[] | null; error: boolean } = { servers: null, error: false };
let inflight: Promise<McpServerSummary[]> | null = null;
let generation = 0;
const listeners = new Set<() => void>();
const snapshot = () => cached;
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function updateMcpServers(servers: McpServerSummary[]): void {
  generation += 1;
  inflight = null;
  cached = { servers: servers.map(({ name, enabled, bot, offFor, optIn }) => ({ name, enabled: Boolean(enabled), ...(bot ? { bot } : {}), ...(optIn ? { optIn: true } : {}), ...(offFor?.length ? { offFor } : {}) })), error: false };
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

export function useMcpServers(): { servers: McpServerSummary[] | null; error: boolean; refresh: () => Promise<McpServerSummary[]> } {
  const current = useSyncExternalStore(subscribe, snapshot, snapshot);
  useEffect(() => {
    void loadMcpServers(true);
  }, []);
  return { ...current, refresh: () => loadMcpServers(true) };
}

/** The servers a bot can be given: every bot's, and its own. */
export function mcpServersOfBot(all: McpServerSummary[], botId: string): McpServerSummary[] {
  return all.filter((server) => !server.bot || server.bot === botId);
}

export function mcpServersForBot(all: McpServerSummary[], bot: McpBotSelection & { id: string }): McpServerSummary[] {
  return mcpServersOfBot(all, bot.id).filter((server) => mcpServerOnForBot(bot, server));
}

/** What ticking or unticking `name` saves for this bot (shared/mcp-bot-access.ts says when it keeps the bot on every server). */
export const mcpSwitch = (servers: McpServerSummary[], bot: McpBotSelection & { id: string }, name: string): McpPickerPatch => mcpPickerToggle(bot, servers, name);

/** What "every enabled server" saves: the selected-only servers a list named stay with the bot. */
export const mcpUseAll = (servers: McpServerSummary[], bot: McpBotSelection): McpPickerPatch => mcpPickerUseAll(bot, servers);
