/** What a bot's own MCP selection says about one server. Pure: no I/O, no clock. */

/** The two bot fields that choose servers. A list is a fixed selection; absent (or null) is "every enabled server". */
export interface McpBotSelection {
  mcpServers?: readonly string[] | null;
}

export interface McpServerSelectionFacts {
  name: string;
}

/** A bot on a fixed list keeps to it; any other bot takes every server. */
export const usesFixedMcpList = (bot: McpBotSelection): bot is { mcpServers: readonly string[] } => Array.isArray(bot.mcpServers);

/** Whether the bot's own selection reaches `server`. Ownership, the on/off switch, policy and health are separate layers. */
export function mcpSelectionAllows(bot: McpBotSelection, server: McpServerSelectionFacts): boolean {
  return !usesFixedMcpList(bot) || bot.mcpServers.includes(server.name);
}

export interface McpServerFacts extends McpServerSelectionFacts {
  enabled: boolean;
  /** The bot a server belongs to; no other bot may use it. */
  bot?: string;
}

/** Whether `bot` can use `server`: on, its own or shared, and selected. */
export function mcpServerOnForBot(bot: McpBotSelection & { id?: string }, server: McpServerFacts): boolean {
  return server.enabled && (!server.bot || server.bot === bot.id) && mcpSelectionAllows(bot, server);
}

/** The names `bot` can use, in the order given. */
export function effectiveMcpNames(bot: McpBotSelection & { id?: string }, servers: readonly McpServerFacts[]): string[] {
  return servers.filter((server) => mcpServerOnForBot(bot, server)).map((server) => server.name);
}
