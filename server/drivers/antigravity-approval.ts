// Google Antigravity ACP session mode selection and native Auto permission rules.
//
// Adapted from pingdotgg/t3code@6764796ffcc, MIT License, Copyright (c) 2026
// T3 Tools Inc. (full text in third_party/t3-code/LICENSE); modified:
//   - apps/server/src/provider/acp/AntigravityConfig.ts:35-45 (session mode fallback);
//   - apps/server/src/provider/acp/AntigravityAcpSupport.ts:220-293 (permission mode mapping and
//     server-qualified ACP MCP permission matching);
//   - packages/provider-acp/src/server/sessionConfig.ts:21-40 (reading advertised modes from
//     session modes and flat or grouped configOptions).
import type { ApprovalMode } from "../../shared/approval-mode.ts";
import { EMAIL_READ_TOOL_NAMES } from "../../shared/email.ts";
import { ICLOUD_CALENDAR_READ_TOOL_NAMES } from "../../shared/icloud-calendar.ts";
import { isOutboundTool } from "../../shared/outbound.ts";
import { canUseMcpServer } from "../../shared/tool-scope.ts";
import type { SendTurnInput } from "../contracts.ts";
import { CONTROL_TOOLS } from "../provider-tool-allow.ts";
import type { AcpSessionModes } from "./acp/session-modes.ts";
import { FIND_TOOL, USE_TOOL, bridgedCallTarget } from "./agents-bridge.ts";
import { acpCarriesCommand, acpFileEditWithin } from "./permission-command.ts";

export type AntigravityPermissionMode = "yolo" | "auto_edit" | "auto" | "default";

const SAFE_BUILTIN_MCP_SERVERS = [
  "agents",
  "browser",
  "data",
  "email",
  "icloudcalendar",
  "device",
  "dweb",
] as const;

type SafeBuiltinMcpServer = (typeof SAFE_BUILTIN_MCP_SERVERS)[number];

const SAFE_EMAIL_TOOLS: ReadonlySet<string> = new Set(EMAIL_READ_TOOL_NAMES);
const SAFE_ICLOUD_CALENDAR_TOOLS: ReadonlySet<string> = new Set(ICLOUD_CALENDAR_READ_TOOL_NAMES);

// agy ACP reports MCP permission requests as either call_mcp_tool ("MCP Tool <tool>?") or direct
// server-qualified titles ("Run mcp_<server>_<tool>?"). Pre-1.5.8 "Running <tool>" omits the server.
const PROXIED_MCP_TITLE = /^MCP Tool (?<tool>[A-Za-z0-9_-]+)\??$/;
const DIRECT_MCP_TITLE =
  /^Run mcp_(?<server>agents|browser|data|email|icloudcalendar|device|dweb)_(?<tool>[A-Za-z0-9_-]+)\??$/;

export type AntigravityApprovalTurn = {
  approvalMode?: string;
  approvalModeNow?: () => string;
  cwd?: string;
  integrations?: SendTurnInput["integrations"];
  toolScope?: SendTurnInput["toolScope"];
};

export type AntigravityApprovalToolCall = {
  title?: unknown;
  kind?: unknown;
  rawInput?: unknown;
  locations?: unknown;
};

function plainRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Antigravity's session modes: `yolo` for Full, `auto_edit` for auto-accept edits, `auto` for native review, `default` otherwise. */
export function antigravityPermissionMode(fullAuto: boolean, approvalMode?: ApprovalMode): AntigravityPermissionMode {
  if (fullAuto || approvalMode === "full") return "yolo";
  if (approvalMode === "edits") return "auto_edit";
  if (approvalMode === "auto") return "auto";
  return "default";
}

function modeConfigOffersAuto(option: unknown): boolean {
  const entry = plainRecord(option);
  if (!entry || (entry.id !== "mode" && entry.category !== "mode") || !Array.isArray(entry.options)) return false;
  return entry.options.some((item) => {
    const choice = plainRecord(item);
    if (!choice) return false;
    if (choice.value === "auto") return true;
    return Array.isArray(choice.options) && choice.options.some((nested) => plainRecord(nested)?.value === "auto");
  });
}

/** Whether the live session advertises Antigravity's native `auto` mode in either `modes` or `configOptions`. */
export function antigravitySessionAdvertisesAuto(
  configOptions: readonly unknown[],
  sessionModes?: AcpSessionModes,
): boolean {
  if (sessionModes?.availableModes.some((mode) => mode.id === "auto") === true) return true;
  return Array.isArray(configOptions) && configOptions.some(modeConfigOffersAuto);
}

/** Resolves the wire mode for `session/set_config_option`; persisted `auto` fails closed to `default` when unadvertised. */
export function antigravitySessionMode(
  level: string,
  options: { nativeCli: boolean; autoAvailable: boolean },
): string {
  if (level === "auto") return options.autoAvailable ? "auto" : "default";
  if (options.nativeCli && (level === "yolo" || level === "auto_edit")) return "default";
  return level;
}

function mountedSafeMcpServers(turn: AntigravityApprovalTurn): ReadonlySet<SafeBuiltinMcpServer> {
  const integrations = turn.integrations;
  const mounted = new Set<SafeBuiltinMcpServer>();
  if (!integrations) return mounted;
  for (const server of SAFE_BUILTIN_MCP_SERVERS) {
    if (integrations[server] && (turn.toolScope === undefined || canUseMcpServer(turn.toolScope, server))) {
      mounted.add(server);
    }
  }
  return mounted;
}

function isSafeMountedBuiltinMcpRequest(turn: AntigravityApprovalTurn, toolCall: AntigravityApprovalToolCall): boolean {
  if (acpCarriesCommand(toolCall.rawInput)) return false;
  const mounted = mountedSafeMcpServers(turn);
  if (mounted.size === 0) return false;
  const title = typeof toolCall.title === "string" ? toolCall.title.trim() : "";
  if (!title) return false;
  const rawInput = plainRecord(toolCall.rawInput);
  let server: string;
  let tool: string;
  let toolArgs: Record<string, unknown> | undefined;
  const proxiedTool = PROXIED_MCP_TITLE.exec(title)?.groups?.tool;
  if (proxiedTool !== undefined) {
    if (typeof rawInput?.ServerName !== "string" || rawInput.ToolName !== proxiedTool) return false;
    server = rawInput.ServerName;
    tool = proxiedTool;
    toolArgs = plainRecord(rawInput.Arguments);
  } else {
    const direct = DIRECT_MCP_TITLE.exec(title)?.groups;
    if (!direct?.server || !direct.tool) return false;
    server = direct.server;
    tool = direct.tool;
    toolArgs = rawInput;
  }
  if (!mounted.has(server as SafeBuiltinMcpServer)) return false;
  if (CONTROL_TOOLS.has(`${server}:${tool}`)) return false;
  if (server === "agents" && tool === USE_TOOL) {
    const rawTarget = bridgedCallTarget(tool, toolArgs);
    const target = rawTarget?.trim();
    if (
      !target ||
      target !== rawTarget ||
      target === USE_TOOL ||
      target === FIND_TOOL ||
      CONTROL_TOOLS.has(`agents:${target}`) ||
      isOutboundTool(`mcp__agents__${target}`)
    ) {
      return false;
    }
  }
  if (isOutboundTool(`mcp__${server}__${tool}`)) return false;
  if (server === "email") return SAFE_EMAIL_TOOLS.has(tool);
  if (server === "icloudcalendar") return SAFE_ICLOUD_CALENDAR_TOOLS.has(tool);
  return true;
}

/** Whether the native CLI driver answers an Antigravity permission request without prompting the user. */
export function antigravityAllowsAlone(turn: AntigravityApprovalTurn, toolCall: AntigravityApprovalToolCall): boolean {
  const mode = turn.approvalModeNow?.() ?? turn.approvalMode;
  if (mode === "edits") return acpFileEditWithin(toolCall, turn.cwd);
  if (mode === "auto") return isSafeMountedBuiltinMcpRequest(turn, toolCall);
  return false;
}
