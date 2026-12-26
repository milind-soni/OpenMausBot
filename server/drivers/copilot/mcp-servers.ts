// OpenMausBot's MCP servers, as ACP names them, in the form a Copilot session takes.
import type { MCPServerConfig } from "@microsoft/copilot-sdk";

import { AGENTS_TOOL_TIMEOUT_SECONDS } from "../agents-tool-limit.ts";

/** Copilot CLI 1.0.129 otherwise ends an MCP tool call after 180 seconds. */
const TOOL_TIMEOUT_MS = AGENTS_TOOL_TIMEOUT_SECONDS * 1000;

// Copilot refuses every function in the reserved `browser` and `computer` namespaces with an HTTP 400 on each turn,
// and names an MCP server's namespace after its config key: only those two keys get a prefix, so other servers keep theirs.
const RESERVED_SERVER_NAMES: ReadonlySet<string> = new Set(["browser", "computer"]);

/** The config key Copilot gets for each server, in order: a reserved name becomes `maus_<name>` (numbered if taken). */
export function copilotServerNames(names: readonly string[]): string[] {
  const taken = new Set(names);
  return names.map((name) => {
    if (!RESERVED_SERVER_NAMES.has(name.toLowerCase())) return name;
    let key = `maus_${name}`;
    for (let n = 2; taken.has(key); n++) key = `maus_${name}_${n}`;
    taken.add(key);
    return key;
  });
}

interface NamedValue { name: string; value: string }
type AcpServer = { name: string } & (
  | { command: string; args?: string[]; env?: NamedValue[] }
  | { type: "http" | "sse"; url: string; headers?: NamedValue[] }
);

export interface CopilotServers {
  servers: Record<string, MCPServerConfig>;
  /** A server's name in OpenMausBot, from the one Copilot was given for it. */
  nameOf(name: string): string;
}

const values = (list: NamedValue[] | undefined) => Object.fromEntries((list ?? []).map(({ name, value }) => [name, value]));

export function copilotServers(given: unknown): CopilotServers {
  const list = (Array.isArray(given) ? given : []) as AcpServer[];
  const keys = copilotServerNames(list.map(({ name }) => name));
  const names = new Map(list.map(({ name }, index) => [keys[index]!, name]));
  return {
    servers: Object.fromEntries(list.map((server, index): [string, MCPServerConfig] => [keys[index]!, "command" in server
      ? { type: "stdio", command: server.command, args: server.args ?? [], env: values(server.env), tools: ["*"], timeout: TOOL_TIMEOUT_MS }
      : { type: server.type, url: server.url, headers: values(server.headers), tools: ["*"], timeout: TOOL_TIMEOUT_MS }])),
    nameOf: (name) => names.get(name) ?? name,
  };
}
