/** Whether an engine keeps the bot's project folder: a backup without it must not take over a turn that works in files. */
export function supportsWorkspaceFiles(driverKind: string): boolean {
  return !["grok", "openai-compat", "minimax", "mistral", "cerebras", "groq", "greenference", "modelgo", "meta"].includes(driverKind);
}

/** The engine fields that decide whether one AI can carry on another's turn, on the server and in the backup list alike. */
export interface RecoveryEngineLike {
  driverKind: string;
  capabilities?: Record<string, unknown>;
}

const RECOVERY_TOOLS = ["agentsMcp", "computerMcp", "composioMcp", "dataMcp", "emailMcp", "deviceMcp",
  "browserMcp", "localComputerMcp", "customMcp", "images"] as const;

export type RecoveryCapabilityProblem = "workspace" | "tools";

/** Why `to` cannot take over `from`'s turn, in the order the server refuses it; null when it can. */
export function recoveryCapabilityProblem(from: RecoveryEngineLike, to: RecoveryEngineLike): RecoveryCapabilityProblem | null {
  if (supportsWorkspaceFiles(from.driverKind) !== supportsWorkspaceFiles(to.driverKind)) return "workspace";
  if (RECOVERY_TOOLS.some((key) => from.capabilities?.[key] === true && to.capabilities?.[key] !== true)) return "tools";
  return null;
}
