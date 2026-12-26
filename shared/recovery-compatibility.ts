import { approvalModeFor, type ApprovalMode } from "./approval-mode.ts";
import { canUseMcpServer, parseToolScope } from "./tool-scope.ts";

/** Whether an engine keeps the bot's project folder: a backup without it must not take over a turn that works in files. */
export function supportsWorkspaceFiles(driverKind: string): boolean {
  return !["grok", "openai-compat", "minimax", "mistral", "cerebras", "groq", "greenference", "modelgo", "meta"].includes(driverKind);
}

/** The engine fields that decide whether one AI can carry on another's turn, on the server and in the backup list alike. */
export interface RecoveryEngineLike {
  driverKind: string;
  capabilities?: Record<string, unknown>;
}

export const RECOVERY_TOOLS = ["agentsMcp", "computerMcp", "composioMcp", "dataMcp", "emailMcp", "deviceMcp",
  "browserMcp", "localComputerMcp", "customMcp", "images"] as const;
export type RecoveryTool = (typeof RECOVERY_TOOLS)[number];

export type RecoveryCapabilityProblem = "workspace" | "tools";

export interface RecoveryUse {
  approvalMode?: ApprovalMode;
  /** Whether this bot or turn actually needs This computer. False when it works elsewhere or is set to Off. */
  localComputer?: boolean;
  browser?: boolean;
  composio?: boolean;
  data?: boolean;
  email?: boolean;
}

export interface RecoveryBotLike {
  approvalMode?: unknown;
  autoApprove?: unknown;
  approvalGrant?: unknown;
  threadId?: string;
  computer?: string | null;
  toolsOff?: readonly string[];
  browser?: boolean;
  composio?: boolean;
  toolScope?: unknown;
}

/** The effective requirements of one bot (and optionally its task) for automatic recovery. */
export function recoveryUseForBot(bot: RecoveryBotLike, task?: { surface?: string | null } | null): RecoveryUse {
  const destination = bot.computer === "off" ? "off" : task?.surface ?? bot.computer;
  const parsed = parseToolScope(bot.toolScope);
  const allows = (server: string) => !parsed.ok || canUseMcpServer(bot.toolScope, server);
  const toolsOff = new Set(bot.toolsOff ?? []);
  return {
    approvalMode: approvalModeFor(bot),
    localComputer: destination === "local",
    browser: bot.browser !== false && destination !== "off" && allows("browser"),
    composio: bot.composio !== false && allows("composio"),
    data: !toolsOff.has("data") && allows("data"),
    email: !toolsOff.has("email") && allows("email"),
  };
}

function missingTool(from: RecoveryEngineLike, to: RecoveryEngineLike, key: RecoveryTool, use?: RecoveryUse): boolean {
  if (key === "localComputerMcp") {
    if (use?.localComputer === false) return false;
    const supports = (capability: unknown) => capability === true || (capability === "full-access" && use?.approvalMode === "full");
    return supports(from.capabilities?.[key]) && !supports(to.capabilities?.[key]);
  }
  if (from.capabilities?.[key] !== true) return false;
  if (key === "browserMcp" && use?.browser === false) return false;
  if (key === "composioMcp" && use?.composio === false) return false;
  if (key === "dataMcp" && use?.data === false) return false;
  if (key === "emailMcp" && use?.email === false) return false;
  return to.capabilities?.[key] !== true;
}

/** Why `to` cannot take over `from`'s turn, in the order the server refuses it; null when it can. */
export function recoveryCapabilityProblem(from: RecoveryEngineLike, to: RecoveryEngineLike, use?: RecoveryUse): RecoveryCapabilityProblem | null {
  if (supportsWorkspaceFiles(from.driverKind) !== supportsWorkspaceFiles(to.driverKind)) return "workspace";
  if (RECOVERY_TOOLS.some((key) => missingTool(from, to, key, use))) return "tools";
  return null;
}
