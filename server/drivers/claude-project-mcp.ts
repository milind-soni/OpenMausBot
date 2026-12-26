import { join } from "node:path";
import { readJson } from "./claude-bot-settings.ts";

/** `<cwd>/.mcp.json`, forwarded verbatim because --strict-mcp-config stops the CLI reading it.
 * A malformed file is ignored. */
export async function projectMcpServers(cwd: string): Promise<Record<string, unknown>> {
  const parsed = await readJson(join(cwd, ".mcp.json"), { links: true });
  const servers = (parsed as { mcpServers?: unknown } | null)?.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return {};
  const out: Record<string, unknown> = {};
  for (const [name, server] of Object.entries(servers as Record<string, unknown>)) {
    if (server && typeof server === "object" && !Array.isArray(server)) out[name] = server;
  }
  return out;
}
