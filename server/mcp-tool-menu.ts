// A turn's tool menu: which MCP tools a model is shown up front and which it reaches through one tool search. The search
// takes over whenever listing everything would pass the provider's own limit or take a large share of the model's context;
// below both, every tool is listed. Nothing is ever left out: what is not listed is searched.
import { LISTED_CHARS_MAX } from "./mcp-directory.ts";

/** search_tools, describe_tool and call_tool. */
export const SEARCH_TOOL_COUNT = 3;
/** Claude Code's own automatic tool search starts where MCP tools pass a tenth of the context window. */
const CONTEXT_SHARE = 0.1;
const CHARS_PER_TOKEN = 4;
const UNKNOWN_CONTEXT_WINDOW = 128_000;

export interface MenuServer {
  name: string;
  /** Each tool's listed size in characters, in the server's own order. */
  tools: readonly number[];
  /** Always listed up front, as far as the provider's count allows; lower claims room first. Undefined for every other server. */
  core?: number;
}

export interface MenuOptions {
  /** How many tools these servers may list in all, the search's own included; null when the provider takes any number. */
  limit: number | null;
  contextWindow?: number;
  /** Tighter character ceiling for non-core listed tools, capped by `menuChars(contextWindow)`. */
  maxChars?: number;
  /** Non-core servers already listed on an earlier turn of this thread, kept in this exact order before `rank` so
   * mid-thread usage changes never reorder or evict previously listed tools and invalidate the prompt cache. */
  pinned?: readonly string[];
  /** Servers the bot used recently, most used first: listed ahead of the rest. */
  rank?: readonly string[];
}

export interface ToolMenu {
  /** How many of each server's tools are listed, from its first, in the order given; the rest are searched. */
  listed: number[];
  searched: boolean;
}

/** How many characters of tools beyond the core a model with `contextWindow` tokens is shown before the search takes over. */
export function menuChars(contextWindow: number | undefined): number {
  const window = contextWindow !== undefined && Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : UNKNOWN_CONTEXT_WINDOW;
  return Math.min(LISTED_CHARS_MAX, Math.floor(window * CONTEXT_SHARE * CHARS_PER_TOKEN));
}

const sum = (sizes: readonly number[]) => sizes.reduce((total, size) => total + size, 0);

/** Core servers first, as far as the count allows (a core server past it is listed in part); then the servers the bot used,
 * most used first, then the smallest, each whole or not at all, while they fit the count and the context share. */
export function planToolMenu(servers: readonly MenuServer[], options: MenuOptions): ToolMenu {
  const countRoom = options.limit === null ? Infinity : Math.max(0, options.limit);
  const baseShare = menuChars(options.contextWindow);
  const shareRoom = options.maxChars !== undefined && Number.isFinite(options.maxChars) && options.maxChars >= 0
    ? Math.min(baseShare, Math.floor(options.maxChars))
    : baseShare;
  const total = sum(servers.map((server) => server.tools.length));
  const extra = sum(servers.filter((server) => server.core === undefined).map((server) => sum(server.tools)));
  if (total <= countRoom && extra <= shareRoom) return { listed: servers.map((server) => server.tools.length), searched: false };
  const listed = servers.map(() => 0);
  let count = countRoom - SEARCH_TOOL_COUNT;
  let chars = shareRoom;
  const indexed = servers.map((server, index) => ({ server, index }));
  for (const { server, index } of indexed.filter((entry) => entry.server.core !== undefined).sort((a, b) => a.server.core! - b.server.core! || a.index - b.index)) {
    listed[index] = Math.max(0, Math.min(server.tools.length, count));
    count -= listed[index]!;
  }
  const pinned = new Map((options.pinned ?? []).map((name, position) => [name, position]));
  const rank = new Map((options.rank ?? []).map((name, position) => [name, position]));
  const pinnedOrder = (entry: { server: MenuServer; index: number }) => pinned.get(entry.server.name) ?? Infinity;
  const rankOrder = (entry: { server: MenuServer; index: number }) => rank.get(entry.server.name) ?? Infinity;
  const rest = indexed.filter((entry) => entry.server.core === undefined)
    .sort((a, b) => pinnedOrder(a) - pinnedOrder(b) || rankOrder(a) - rankOrder(b) || a.server.tools.length - b.server.tools.length || a.index - b.index);
  for (const { server, index } of rest) {
    const size = sum(server.tools);
    if (server.tools.length > count || size > chars) continue;
    listed[index] = server.tools.length;
    count -= server.tools.length;
    chars -= size;
  }
  return { listed, searched: servers.some((server, index) => listed[index]! < server.tools.length) };
}
