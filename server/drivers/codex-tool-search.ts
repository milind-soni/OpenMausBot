// Codex turns on a ChatGPT plan or a direct endpoint carry no hosted tool_search, so every MCP tool they are handed loads up
// front. Each server past the core gets OpenMausBot's own search (its remote proxy, or a gate for a command server), and
// the tool menu decides from the lists those mounts recorded last time which of them search from the start; a server with
// no record yet searches only once it alone is too big to list.
import { join } from "node:path";

import { OWN_APPS_SERVER } from "../../shared/own-apps.ts";
import type { SendTurnInput } from "../contracts.ts";
import { DATA_DIR } from "../config.ts";
import type { ToolSearchMount } from "../mcp-gate-config.ts";
import { planToolMenu } from "../mcp-tool-menu.ts";
import { modelContextWindow } from "../model-context-window.ts";
import { readRecordedToolList } from "../tool-list-share.ts";
import { conversationServerRank } from "../tool-usage.ts";
import { toolListRecordPath } from "./session-tool-budget.ts";

/** Listed whole on every turn: the agents server, what a computer-use turn acts through, and the connected apps' own
 * search and run tools. */
const CORE_SERVERS: ReadonlySet<string> = new Set(["agents", "computer", "browser", "composio", OWN_APPS_SERVER]);

/** Each server's search for a turn, or undefined for one listed as it is. `servers` are the turn's server names. */
export function codexToolSearch(turn: SendTurnInput, searches: boolean, servers: readonly string[], recordsDir = join(DATA_DIR, "tool-list-records")): (name: string) => ToolSearchMount | undefined {
  if (!searches) return () => undefined;
  const botId = turn.botId ?? "";
  const candidates = servers.filter((name) => !CORE_SERVERS.has(name));
  const records = new Map(candidates.map((name) => [name, toolListRecordPath(recordsDir, botId, name)]));
  const known = candidates.flatMap((name) => {
    const tools = readRecordedToolList(records.get(name)!);
    return tools ? [{ name, tools: tools.map((tool) => JSON.stringify(tool).length) }] : [];
  });
  const menu = planToolMenu(known, { limit: null, contextWindow: modelContextWindow(turn.model), rank: conversationServerRank(turn.botId, turn.threadId) });
  const left = new Set(known.filter((server, index) => menu.listed[index]! < server.tools.length).map((server) => server.name));
  return (name) => {
    const record = records.get(name);
    if (record === undefined) return undefined;
    return { ...(left.has(name) ? { always: true } : {}), ...(botId ? { record } : {}) };
  };
}
