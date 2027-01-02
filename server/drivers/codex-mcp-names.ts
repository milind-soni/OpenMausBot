// Custom MCP servers reach codex as `-c mcp_servers.<name>.…` overrides, which codex merges into a
// same-named config.toml table; a stdio command over a remote `url` is "invalid configuration" and kills
// the turn, so a colliding server mounts under a name of its own.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { McpServerSpec } from "../contracts.ts";
import { parseToml } from "../toml-lite.ts";

const HEADER = /^[ \t]*\[[ \t]*mcp_servers[ \t]*\.[ \t]*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))[ \t]*[.\]]/gm;

/** Best-effort table-header names when config.toml cannot be parsed. */
export function mcpServerNamesInToml(toml: string): Set<string> {
  const names = new Set<string>();
  for (const match of toml.matchAll(HEADER)) {
    const name = match[1] !== undefined ? match[1].replace(/\\(.)/g, "$1") : match[2] ?? match[3];
    if (name) names.add(name);
  }
  return names;
}

/** config.toml's servers: every name it declares, and each one's table where the file can be read. */
export interface CodexConfigMcp {
  names: Set<string>;
  tables: Record<string, unknown>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function codexConfigMcp(env: Record<string, string | undefined>): CodexConfigMcp {
  const codexHome = env.CODEX_HOME || join(env.HOME || env.USERPROFILE || homedir(), ".codex");
  let text = "";
  try {
    text = readFileSync(join(codexHome, "config.toml"), "utf8");
  } catch {}
  let tables: Record<string, unknown> = {};
  try {
    const servers = parseToml(text).mcp_servers;
    if (isRecord(servers)) tables = servers;
    return { names: new Set(Object.keys(tables)), tables };
  } catch {}
  return { names: mcpServerNamesInToml(text), tables };
}

/** Disable literal config keys before mounting per-turn servers. Codex splits CLI paths at every dot, so a whole-table override preserves literal names; it must precede the per-mount CLI overrides. */
export function codexMcpDisableArgs(names: ReadonlySet<string>): string[] {
  if ([...names].some((name) => !/^[A-Za-z0-9_-]+$/.test(name))) {
    const tables = [...names].map((name) => `${JSON.stringify(name)} = { enabled = false }`).join(", ");
    return ["-c", `mcp_servers={ ${tables} }`];
  }
  return [...names].flatMap((name) => ["-c", `mcp_servers.${name}.enabled=false`]);
}

export function codexConfigMcpServerNames(env: Record<string, string | undefined>): Set<string> {
  return codexConfigMcp(env).names;
}

const texts = (value: unknown): Record<string, string> =>
  isRecord(value) ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, String(entry)])) : {};
const address = (url: string) => {
  try {
    return new URL(url).href;
  } catch {
    return url.trim();
  }
};

/** Whether codex already starts `server` itself from config.toml under `name`, as a server brought in from there: the
 * same command, arguments and environment, or the same address and headers. A turn without a tool selection runs
 * config.toml's servers, so mounting it as well would run it twice; one with a selection switches them off. */
export function codexConfigRunsServer(config: CodexConfigMcp, name: string, server: McpServerSpec): boolean {
  const table = config.tables[name];
  if (!isRecord(table) || table.enabled === false) return false;
  if ("url" in server) {
    return typeof table.url === "string" && address(table.url) === address(server.url) && isDeepStrictEqual(texts(table.http_headers), server.headers);
  }
  const args = Array.isArray(table.args) ? table.args.map(String) : [];
  return table.command === server.command && isDeepStrictEqual(args, server.args) && isDeepStrictEqual(texts(table.env), server.env);
}

export function mountedMcpServerName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) return name;
  let candidate = `${name}_openmausbot`;
  for (let i = 2; taken.has(candidate); i++) candidate = `${name}_openmausbot${i}`;
  return candidate;
}

/** Each server with the name it mounts under, unique among them and `taken`. */
export function namedMcpMounts<T>(servers: ReadonlyArray<readonly [string, T]>, taken: Iterable<string>): Array<{ name: string; mountName: string; server: T }> {
  const used = new Set(taken);
  return servers.map(([name, server]) => {
    const mountName = mountedMcpServerName(name, used);
    used.add(mountName);
    return { name, mountName, server };
  });
}

/** The configured server codex means by `codexName`: the one mounted under it, or one left to run from config.toml,
 * which keeps its own name. A renamed server's own name belongs to a different server in config.toml. */
export function configuredMcpServerName(codexName: unknown, configured: readonly string[], mounts: ReadonlyArray<{ name: string; mountName: string }>): string | undefined {
  const mounted = mounts.find(({ mountName }) => mountName === codexName);
  if (mounted) return mounted.name;
  return configured.find((name) => name === codexName && !mounts.some((mount) => mount.name === name));
}

/** Codex asks 'Allow the <server> MCP server to run tool "<tool>"?'. The tool runs from the first quote to the closing
 * `"?`, so `web_search" …` cannot pass for web_search. */
export function codexAskedMcpTool(message: string): string | undefined {
  return / to run tool "(.*)"\?$/.exec(message)?.[1];
}
