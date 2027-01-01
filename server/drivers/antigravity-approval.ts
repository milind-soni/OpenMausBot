// Google Antigravity ACP session mode selection and native Auto permission rules.
//
// Adapted from pingdotgg/t3code@6764796ffcc, MIT License, Copyright (c) 2026
// T3 Tools Inc. (full text in third_party/t3-code/LICENSE); modified:
//   - apps/server/src/provider/acp/AntigravityConfig.ts:35-45 (session mode fallback);
//   - apps/server/src/provider/acp/AntigravityAcpSupport.ts:220-293 (permission mode mapping and
//     server-qualified ACP MCP permission matching);
//   - packages/provider-acp/src/server/sessionConfig.ts:21-40 (reading advertised modes from
//     session modes and flat or grouped configOptions).
import { dirname } from "node:path";

import type { ApprovalMode } from "../../shared/approval-mode.ts";
import { EMAIL_READ_TOOL_NAMES } from "../../shared/email.ts";
import { ICLOUD_CALENDAR_READ_TOOL_NAMES } from "../../shared/icloud-calendar.ts";
import { isOutboundTool } from "../../shared/outbound.ts";
import { isPhoneToolName, isPhoneWrite } from "../../shared/phone-apps.ts";
import { allowsTool, canUseMcpServer } from "../../shared/tool-scope.ts";
import type { SendTurnInput } from "../contracts.ts";
import { CONTROL_TOOLS } from "../provider-tool-allow.ts";
import { reportedConfigValue } from "./acp/applied-config.ts";
import { readSessionModes, type AcpSessionModes } from "./acp/session-modes.ts";
import { FIND_TOOL, USE_TOOL, bridgedCallTarget } from "./agents-bridge.ts";
import { acpCarriesCommand, acpFileEditWithin, acpFileReadWithin } from "./permission-command.ts";

export type AntigravityPermissionMode = "yolo" | "auto_edit" | "auto" | "default";

export type AntigravityModeControl =
  | { kind: "configOption"; configId: string; autoAvailable: boolean }
  | { kind: "sessionModes"; autoAvailable: boolean };

const SAFE_BUILTIN_MCP_SERVERS = [
  "agents",
  "browser",
  "data",
  "email",
  "icloudcalendar",
  "device",
] as const;

type SafeBuiltinMcpServer = (typeof SAFE_BUILTIN_MCP_SERVERS)[number];

const SAFE_EMAIL_TOOLS: ReadonlySet<string> = new Set(EMAIL_READ_TOOL_NAMES);
const SAFE_ICLOUD_CALENDAR_TOOLS: ReadonlySet<string> = new Set(ICLOUD_CALENDAR_READ_TOOL_NAMES);
const COMMAND_EXECUTION_TOOLS: ReadonlySet<string> = new Set(["agents:vm_exec"]);
const DANGEROUS_TOOL_KIND = /^(?:execute|edit|delete|move)$/i;

// agy ACP reports MCP permission requests as either call_mcp_tool ("MCP Tool <tool>?") or direct
// server-qualified titles ("Run mcp_<server>_<tool>?"). Pre-1.5.8 "Running <tool>" omits the server.
const PROXIED_MCP_TITLE = /^MCP Tool (?<tool>[A-Za-z0-9_-]+)\??$/;
const DIRECT_MCP_TITLE =
  /^Run mcp_(?<server>agents|browser|data|email|icloudcalendar|device)_(?<tool>[A-Za-z0-9_-]+)\??$/;

export type AntigravityApprovalTurn = {
  threadId?: string;
  approvalMode?: string;
  approvalModeNow?: () => string;
  cwd?: string;
  integrations?: SendTurnInput["integrations"];
  toolScope?: SendTurnInput["toolScope"];
  /** The copies the driver staged of this turn's skills. */
  skillFiles?: SendTurnInput["skillFiles"];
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

function configOptionOffersAuto(entry: Record<string, unknown>): boolean {
  if (!Array.isArray(entry.options)) return false;
  return entry.options.some((item) => {
    const choice = plainRecord(item);
    if (!choice) return false;
    if (choice.value === "auto") return true;
    return Array.isArray(choice.options) && choice.options.some((nested) => plainRecord(nested)?.value === "auto");
  });
}

function findModeConfigOption(configOptions: readonly unknown[]): Record<string, unknown> | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  let byCategory: Record<string, unknown> | undefined;
  for (const option of configOptions) {
    const entry = plainRecord(option);
    if (!entry || typeof entry.id !== "string" || !entry.id.trim()) continue;
    if (entry.id === "mode") return entry;
    if (!byCategory && entry.category === "mode") byCategory = entry;
  }
  return byCategory;
}

/** Resolves the session's active permission mode control so advertisement and application always agree. */
export function antigravityModeControl(
  configOptions: readonly unknown[],
  sessionModes?: AcpSessionModes,
): AntigravityModeControl | null {
  const modeOption = findModeConfigOption(configOptions);
  if (modeOption) {
    return {
      kind: "configOption",
      configId: modeOption.id as string,
      autoAvailable: configOptionOffersAuto(modeOption),
    };
  }
  if (sessionModes && sessionModes.availableModes.length > 0) {
    return {
      kind: "sessionModes",
      autoAvailable: sessionModes.availableModes.some((mode) => mode.id === "auto"),
    };
  }
  return null;
}

/** Whether the live session's active mode control advertises Antigravity's native `auto` mode. */
export function antigravitySessionAdvertisesAuto(
  configOptions: readonly unknown[],
  sessionModes?: AcpSessionModes,
): boolean {
  return antigravityModeControl(configOptions, sessionModes)?.autoAvailable === true;
}

/** Whether the live session's active mode control currently reports Antigravity's native `auto` mode. */
export function antigravityReportedModeIsAuto(sessionConfig: unknown): boolean {
  const record = plainRecord(sessionConfig);
  if (!record) return false;
  if (typeof record.notifiedModeId === "string" && record.notifiedModeId !== "auto") return false;
  const configOptions = Array.isArray(record.configOptions) ? record.configOptions : [];
  const sessionModes = readSessionModes(record) ?? undefined;
  const modeControl = antigravityModeControl(configOptions, sessionModes);
  if (!modeControl) return false;
  if (modeControl.kind === "configOption") {
    return reportedConfigValue(configOptions, modeControl.configId) === "auto";
  }
  return sessionModes?.currentModeId === "auto";
}

/** Resolves the wire mode for `session/set_config_option` or `session/set_mode`; unadvertised `auto` fails closed to `default`. */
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

function ambiguousWithCustomServer(
  server: string,
  tool: string,
  custom: Record<string, unknown> | undefined,
): boolean {
  if (!custom) return false;
  const combined = `${server}_${tool}`.toLowerCase();
  for (const name of Object.keys(custom)) {
    const trimmed = name.trim().toLowerCase();
    if (!trimmed) continue;
    const normalized = trimmed.replace(/[^a-z0-9]/g, "_");
    if (combined.startsWith(`${trimmed}_`) || combined.startsWith(`${normalized}_`)) return true;
  }
  return false;
}

function isSafeMountedBuiltinMcpRequest(turn: AntigravityApprovalTurn, toolCall: AntigravityApprovalToolCall): boolean {
  if (acpCarriesCommand(toolCall.rawInput)) return false;
  if (typeof toolCall.kind === "string" && DANGEROUS_TOOL_KIND.test(toolCall.kind.trim())) return false;
  if (Array.isArray(toolCall.locations) && toolCall.locations.length > 0) return false;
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
    if (rawInput.Arguments !== undefined && plainRecord(rawInput.Arguments) === undefined) return false;
    server = rawInput.ServerName;
    tool = proxiedTool;
    toolArgs = plainRecord(rawInput.Arguments);
  } else {
    if (toolCall.rawInput !== undefined && rawInput === undefined) return false;
    if (rawInput !== undefined && (rawInput.ServerName !== undefined || rawInput.ToolName !== undefined)) return false;
    const direct = DIRECT_MCP_TITLE.exec(title)?.groups;
    if (!direct?.server || !direct.tool) return false;
    if (ambiguousWithCustomServer(direct.server, direct.tool, turn.integrations?.custom)) return false;
    server = direct.server;
    tool = direct.tool;
    toolArgs = rawInput;
  }
  if (acpCarriesCommand(toolArgs)) return false;
  if (!mounted.has(server as SafeBuiltinMcpServer)) return false;
  if (CONTROL_TOOLS.has(`${server}:${tool}`) || COMMAND_EXECUTION_TOOLS.has(`${server}:${tool}`)) return false;
  if (turn.toolScope !== undefined && !allowsTool(turn.toolScope, { kind: "mcp", server, name: tool }, toolArgs ?? {})) {
    return false;
  }
  if (server === "agents" && tool === USE_TOOL) {
    const rawTarget = bridgedCallTarget(tool, toolArgs);
    const target = rawTarget?.trim();
    if (toolArgs?.arguments !== undefined && plainRecord(toolArgs.arguments) === undefined) return false;
    const innerArgs = plainRecord(toolArgs?.arguments);
    if (
      !target ||
      target !== rawTarget ||
      target === USE_TOOL ||
      target === FIND_TOOL ||
      CONTROL_TOOLS.has(`agents:${target}`) ||
      COMMAND_EXECUTION_TOOLS.has(`agents:${target}`) ||
      acpCarriesCommand(innerArgs) ||
      isOutboundTool(`mcp__agents__${target}`) ||
      (turn.toolScope !== undefined &&
        !allowsTool(turn.toolScope, { kind: "mcp", server: "agents", name: target }, innerArgs ?? {}))
    ) {
      return false;
    }
    return target === "list_bots";
  }
  if (isOutboundTool(`mcp__${server}__${tool}`)) return false;
  if (server === "email") return SAFE_EMAIL_TOOLS.has(tool);
  if (server === "icloudcalendar") return SAFE_ICLOUD_CALENDAR_TOOLS.has(tool);
  if (server === "device") return isPhoneToolName(tool) && !isPhoneWrite(tool);
  if (server === "agents") return tool === "list_bots" || tool === FIND_TOOL;
  return server === "browser" && tool === "agent_browser_snapshot";
}

/** Whether the native CLI driver answers an Antigravity permission request without prompting the user. */
export function antigravityAllowsAlone(
  turn: AntigravityApprovalTurn,
  toolCall: AntigravityApprovalToolCall,
  options: { nativeAutoActive?: boolean } = {},
): boolean {
  // Security: only a file inside a folder the app itself staged for this turn. The CLI asks for every read outside its
  // session folder, at every level.
  if (acpFileReadWithin(toolCall, (turn.skillFiles ?? []).map(dirname))) return true;
  const mode = turn.approvalModeNow?.() ?? turn.approvalMode;
  if (mode === "edits") return acpFileEditWithin(toolCall, turn.cwd);
  if (mode === "auto") return options.nativeAutoActive === true && isSafeMountedBuiltinMcpRequest(turn, toolCall);
  return false;
}
