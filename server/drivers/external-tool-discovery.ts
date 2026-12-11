import { boundaryToolCall, boundaryDirectoryServers } from "../discovery-boundary.ts";
import { OWN_APPS_SERVER } from "../../shared/own-apps.ts";
import { isDeepStrictEqual } from "node:util";
import { allowsTool, canUseMcpServer } from "../../shared/tool-scope.ts";
import type { SendTurnInput } from "../contracts.ts";

/** Opt in only Antigravity ACP external MCP mounts; unset or any other value keeps upstream automatic allocation. */
export const ANTIGRAVITY_TOOL_DISCOVERY_ENV = "OMB_ANTIGRAVITY_TOOL_DISCOVERY";
/** Marks a forced directory relay whose advertised triplet must fit its reserved share. */
export const TOOL_DIRECTORY_ENV = "OMB_TOOL_DIRECTORY";
export const DIRECTORY_SHARE_BYTES = 4_096;
export const DIRECTORY_ENTRYPOINTS = ["search_tools", "describe_tool", "call_tool"] as const;

export function externalToolDiscoveryEnabled(engine: string | undefined, env: Record<string, string | undefined>): boolean {
  return engine === "antigravityAgent" && env[ANTIGRAVITY_TOOL_DISCOVERY_ENV] === "1";
}

type Json = Record<string, any>;
const object = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);

export function externalDiscoveryServers(turn: SendTurnInput): Set<string> {
  const integrations = turn.integrations;
  const own = new Set(Object.entries({ agents: integrations?.agents, browser: integrations?.browser, data: integrations?.data,
    email: integrations?.email, device: integrations?.device, computer: integrations?.localComputer, composio: integrations?.composio, [OWN_APPS_SERVER]: integrations?.composioOwn })
    .filter(([, server]) => server !== undefined).map(([name]) => name));
  return new Set(Object.keys(integrations?.custom ?? {}).filter((server) => !own.has(server)));
}

export function directoryToolCall(toolCall: Json, turn: SendTurnInput): { toolCall: Json; directory: boolean; invalid?: true; rejection?: "validation_rejected" | "security_rejected" | "stale_catalog"; diagnostic?: string } {
  const selected = boundaryToolCall(toolCall, turn);
  if (selected) return selected;
  const servers = [...new Set([...externalDiscoveryServers(turn), ...boundaryDirectoryServers(turn)])];
  const name = typeof toolCall.name === "string" ? toolCall.name : String(toolCall.title ?? "").replace(/^Run /u, "");
  const titleName = String(toolCall.title ?? "").replace(/^Run /u, "");
  let raw = toolCall.rawInput ?? toolCall.args;
  let server: string | undefined;
  let metadata = false;
  let emptyNativeCall = false;
  // Antigravity 1.5.26 uses one generic name for lazy MCP calls; identity is inside its arguments.
  if (name === "call_mcp_tool" || titleName.startsWith("MCP Tool ")) {
    if (!object(raw) || typeof raw.ServerName !== "string") return { toolCall, directory: true, invalid: true, rejection: "validation_rejected" };
    if (!servers.includes(raw.ServerName)) return { toolCall, directory: false };
    server = raw.ServerName;
    if (name !== "call_mcp_tool" || typeof raw.ToolName !== "string" || (titleName && titleName !== `MCP Tool ${raw.ToolName}`)
      || !object(raw.Arguments)) return { toolCall, directory: true, invalid: true, rejection: "validation_rejected" };
    emptyNativeCall = raw.ToolName === "call_tool" && Object.keys(raw.Arguments).length === 0;
    metadata = raw.ToolName === "search_tools" || raw.ToolName === "describe_tool";
    raw = raw.ToolName === "call_tool" ? raw.Arguments : { name: raw.ToolName, arguments: raw.Arguments };
  } else {
    const direct = servers.flatMap((candidate) => DIRECTORY_ENTRYPOINTS.map((entry) => ({ server: candidate, entry, name: `mcp_${candidate}_${entry}` })))
      .find((candidate) => name === candidate.name || titleName === candidate.name);
    if (!direct) return { toolCall, directory: false };
    server = direct.server;
    if (name !== direct.name || (titleName && titleName !== direct.name)) return { toolCall, directory: true, invalid: true, rejection: "security_rejected" };
    metadata = direct.entry !== "call_tool";
    if (metadata) raw = { name: direct.entry, arguments: raw };
  }
  if (toolCall.rawInput !== undefined && toolCall.args !== undefined && !isDeepStrictEqual(toolCall.rawInput, toolCall.args)) return { toolCall, directory: true, invalid: true, rejection: "security_rejected" };
  if (!canUseMcpServer(turn.toolScope, server)) return { toolCall, directory: true, invalid: true, rejection: "security_rejected" };
  // Only this exact recognized empty native wrapper gets actionable guidance.
  // Identity agreement and server scope were checked first; never infer an action.
  if (emptyNativeCall) return { toolCall, directory: true, invalid: true, rejection: "validation_rejected",
    diagnostic: `The ${server} tool call omitted the action name. Use {"name":"exact_action","arguments":{}} with the exact name returned by search_tools. Even a zero-input tool requires name.` };
  if (!object(raw) || typeof raw.name !== "string" || !/^[a-zA-Z0-9_.-]{1,200}$/u.test(raw.name)
    || (!metadata && DIRECTORY_ENTRYPOINTS.some((entry) => entry === raw.name))) return { toolCall, directory: true, invalid: true, rejection: "validation_rejected" };
  // Keep legacy object transport strict. JSON text belongs only to an explicitly
  // advertised arguments_json alias, never to this wrapper's arguments field.
  if (raw.arguments !== undefined && !object(raw.arguments)) return { toolCall, directory: true, invalid: true, rejection: "validation_rejected",
    ...(typeof raw.arguments === "string" && !metadata ? { diagnostic:
      "The discovered action was not run: call_tool arguments must be an object, not JSON text. Use {\"name\":\"exact_action\",\"arguments\":{}} with the original input fields inside arguments. JSON text is accepted only by an explicitly advertised arguments_json alias." } : {}) };
  const args = raw.arguments ?? {};
  if (!metadata && !allowsTool(turn.toolScope, { kind: "mcp", server, name: raw.name }, args)) return { toolCall, directory: true, invalid: true, rejection: "security_rejected" };
  return { directory: true, toolCall: { ...toolCall, name: `mcp__${server}__${raw.name}`, title: `mcp__${server}__${raw.name}`, kind: "other", rawInput: args } };
}

export function directoryToolUpdate(update: Json | null | undefined, turn: SendTurnInput, engine: string, env: Record<string, string | undefined>): { toolCall: Json | null | undefined; directory: boolean } {
  if (!update || !["tool_call", "tool_call_update"].includes(update.sessionUpdate) || !externalToolDiscoveryEnabled(engine, env)) return { toolCall: update, directory: false };
  const resolved = directoryToolCall(update, turn);
  return resolved.directory
    ? { toolCall: resolved.invalid ? { ...update, title: "Unresolved discovered action", rawInput: {} } : resolved.toolCall, directory: true }
    : { toolCall: update, directory: false };
}
