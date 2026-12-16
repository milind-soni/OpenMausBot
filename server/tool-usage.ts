// Which MCP servers and tools each bot actually calls, and when it last did: small, bounded and kept on disk, so a turn's
// tool menu can list what a bot uses up front and leave the rest to the tool search.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { mcpServerOfTool } from "./mcp-failure.ts";
import { OWN_APPS_SERVER } from "../shared/own-apps.ts";

export interface ToolUse { count: number; /** Epoch milliseconds of the last call. */ last: number }
export interface BotToolUsage {
  servers: Record<string, ToolUse>;
  /** Keyed `<server>:<tool>`; a server name never holds a colon. */
  tools: Record<string, ToolUse>;
}

const MAX_BOTS = 1_000;
const MAX_SERVERS = 100;
const MAX_TOOLS = 200;
const SAVE_DELAY_MS = 2_000;
const DAY_MS = 24 * 60 * 60_000;
/** A call counts half as much after a week. */
const HALF_LIFE_MS = 7 * DAY_MS;
/** Past this a server no longer counts as one the bot uses. */
export const RECENT_MS = 30 * DAY_MS;
const RANKED_CONVERSATIONS = 500;
const BUILT_IN_SERVERS = ["agents", "browser", "computer", "composio", OWN_APPS_SERVER, "data", "email", "device", "icloudcalendar"];

let file = join(DATA_DIR, "tool-usage.json");
let usage: Map<string, BotToolUsage> | undefined;
let timer: NodeJS.Timeout | undefined;
const ranked = new Map<string, readonly string[]>();

function isUse(value: unknown): value is ToolUse {
  const use = value as ToolUse | null;
  return !!use && typeof use === "object" && Number.isFinite(use.count) && use.count > 0 && Number.isFinite(use.last);
}

function uses(value: unknown, max: number): Record<string, ToolUse> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return newest(Object.fromEntries(Object.entries(value).filter(([, use]) => isUse(use))) as Record<string, ToolUse>, max);
}

function newest(record: Record<string, ToolUse>, max: number): Record<string, ToolUse> {
  const entries = Object.entries(record);
  return entries.length <= max ? record : Object.fromEntries(entries.sort((a, b) => b[1].last - a[1].last).slice(0, max));
}

function loaded(): Map<string, BotToolUsage> {
  if (usage) return usage;
  usage = new Map();
  try {
    const bots = (JSON.parse(readFileSync(file, "utf8")) as { bots?: unknown }).bots;
    if (bots && typeof bots === "object" && !Array.isArray(bots)) {
      for (const [botId, value] of Object.entries(bots).slice(-MAX_BOTS)) {
        const entry = (value ?? {}) as { servers?: unknown; tools?: unknown };
        usage.set(botId, { servers: uses(entry.servers, MAX_SERVERS), tools: uses(entry.tools, MAX_TOOLS) });
      }
    }
  } catch {}
  return usage;
}

/** Writes what is held now; a write that fails leaves the next call to try again. */
export function flushToolUsage(): void {
  if (timer) clearTimeout(timer);
  timer = undefined;
  if (!usage) return;
  try {
    writeFileAtomic(file, JSON.stringify({ bots: Object.fromEntries(usage) }), { mode: 0o600 });
  } catch (error) {
    console.warn(`[tool-usage] could not save: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function bump(record: Record<string, ToolUse>, key: string, at: number): void {
  const use = record[key];
  record[key] = { count: (use?.count ?? 0) + 1, last: Math.max(at, use?.last ?? 0) };
}

/** One call `bot` made to `tool` on `server`. */
export function noteToolUse(botId: string | undefined, server: string, tool: string, at = Date.now()): void {
  if (!botId || !server || !tool || server.includes(":")) return;
  const bots = loaded();
  const entry = bots.get(botId) ?? { servers: {}, tools: {} };
  bots.delete(botId);
  bots.set(botId, entry);
  if (bots.size > MAX_BOTS) bots.delete(bots.keys().next().value!);
  bump(entry.servers, server, at);
  bump(entry.tools, `${server}:${tool}`, at);
  entry.servers = newest(entry.servers, MAX_SERVERS);
  entry.tools = newest(entry.tools, MAX_TOOLS);
  timer ??= setTimeout(flushToolUsage, SAVE_DELAY_MS);
  timer.unref?.();
}

/** A finished step named `step` as its engine spells it, counted when it names a tool of a built-in or one of `servers`. */
export function noteToolStep(botId: string | undefined, step: string, servers: readonly string[], at = Date.now()): void {
  const server = mcpServerOfTool(step, [...new Set([...BUILT_IN_SERVERS, ...servers])]);
  if (!server) return;
  const own = server.toLowerCase(), flat = own.replace(/[^a-z0-9_]+/g, "_"), name = step.toLowerCase();
  const prefix = [`mcp__${own}__`, `${own}__`, `${own}.`, `${flat}_`].find((start) => name.startsWith(start));
  const tool = prefix ? step.slice(prefix.length) : "";
  if (tool) noteToolUse(botId, server, tool, at);
}

/** What `bot` has called, newest first within the bounds kept; empty for a bot that has called nothing. */
export function toolUsageOf(botId: string): BotToolUsage {
  const entry = loaded().get(botId);
  return { servers: { ...entry?.servers }, tools: { ...entry?.tools } };
}

/** How much `use` counts at `now`: its calls, halved for each week since the last one; 0 past RECENT_MS. */
export function useScore(use: ToolUse | undefined, now = Date.now()): number {
  if (!use) return 0;
  const age = Math.max(0, now - use.last);
  return age > RECENT_MS ? 0 : use.count * 0.5 ** (age / HALF_LIFE_MS);
}

/** The servers `bot` used recently, most used first. */
export function recentServers(botId: string | undefined, now = Date.now()): string[] {
  if (!botId) return [];
  const { servers } = toolUsageOf(botId);
  return Object.entries(servers).map(([name, use]) => ({ name, score: useScore(use, now) })).filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map((entry) => entry.name);
}

/** recentServers as the conversation's first turn read it: a tool list that changes mid-conversation makes the model read
 * the whole prompt again, so a conversation keeps its order and a new one takes the latest. */
export function conversationServerRank(botId: string | undefined, conversation: string | undefined): readonly string[] {
  if (!botId) return [];
  if (!conversation) return recentServers(botId);
  const key = `${botId}\0${conversation}`;
  const known = ranked.get(key);
  if (known) return known;
  const order = recentServers(botId);
  ranked.set(key, order);
  if (ranked.size > RANKED_CONVERSATIONS) ranked.delete(ranked.keys().next().value!);
  return order;
}

/** Tests only: reads and writes `path` from now on, with nothing held. */
export function useToolUsageFile(path: string): void {
  if (timer) clearTimeout(timer);
  timer = undefined;
  file = path;
  usage = undefined;
  ranked.clear();
}
