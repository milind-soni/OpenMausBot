import type { SendTurnInput, StdioMcpSpec } from "../contracts.ts";
import { plainRecord } from "./codex-app-approval.ts";
import { codexShellDisabled } from "./codex-guest.ts";
import type { McpApprovalMode } from "./codex-mcp-mount.ts";
import { PLAN_TOKEN_BRIDGE_ENV } from "./codex-plan-token.ts";
import { shellOff } from "./shell-off.ts";

/** Thread-config overrides adding `patterns` to the person's shell exclusions. Codex keeps two
 * representations, the `exclude`/`include_only` lists and the `filters` table, and a higher layer
 * that writes one drops the other below it (codex-cli 0.160, which reports unset fields as null). */
function extendShellExclusions(policy: Record<string, unknown>, patterns: readonly string[]): Record<string, unknown> {
  const unconfirmed = () => new Error("Codex could not confirm its shell environment exclusions. No prompt was sent.");
  const exclude = policy.exclude ?? undefined;
  const filters = policy.filters ?? undefined;
  if (exclude !== undefined && (!Array.isArray(exclude) || exclude.some(name => typeof name !== "string"))) throw unconfirmed();
  if (filters === undefined) {
    return { "shell_environment_policy.exclude": [...new Set([...(exclude ?? []) as string[], ...patterns])] };
  }
  const table = plainRecord(filters);
  if (!table || Object.values(table).some(action => action !== "exclude" && action !== "include")) throw unconfirmed();
  // One Codex layer cannot mix the two; writing filters would drop the lists.
  if (exclude !== undefined || (policy.include_only ?? undefined) !== undefined) throw unconfirmed();
  // Patterns match, merge across layers, and must be unique ignoring case.
  const ours = new Set(patterns.map(pattern => pattern.toLowerCase()));
  return { "shell_environment_policy.filters": Object.fromEntries([
    ...Object.entries(table).filter(([pattern]) => !ours.has(pattern.toLowerCase())),
    ...patterns.map(pattern => [pattern, "exclude"]),
  ]) };
}

export function bindCodexTurnConfig(
  effectiveConfig: unknown, threadConfig: { config?: Record<string, unknown> }, turn: SendTurnInput,
  { privateEnv, provenPrivateEnv, plan, authBridge, selectedMcp, selectedApprovals }: {
    readonly privateEnv: readonly string[];
    readonly provenPrivateEnv: boolean;
    readonly plan: boolean;
    readonly authBridge: boolean;
    readonly selectedMcp: ReadonlyMap<string, StdioMcpSpec>;
    readonly selectedApprovals: ReadonlyMap<string, McpApprovalMode>;
  },
): void {
  const action = turn.localTurnAction;
  if (action || privateEnv.length || authBridge) {
    const snapshot = (effectiveConfig as { features?: { shell_snapshot?: unknown } } | null)?.features?.shell_snapshot;
    if (provenPrivateEnv || authBridge ? snapshot !== false : snapshot === true) {
      throw new Error("Codex could not disable inherited shell snapshots. No prompt was sent.");
    }
  }
  if (action) {
    const agents = selectedMcp.get("agents");
    const mount = plainRecord(plainRecord(plainRecord(effectiveConfig)?.mcp_servers)?.agents);
    if (!agents || !mount || mount.enabled === false || mount.url != null ||
        mount.command !== agents.command || JSON.stringify(mount.args ?? []) !== JSON.stringify(agents.args) ||
        !Array.isArray(mount.env_vars) ||
        JSON.stringify([...mount.env_vars].sort()) !== JSON.stringify(Object.keys(agents.env).sort()) ||
        (mount.env != null && Object.keys(plainRecord(mount.env) ?? { invalid: true }).length !== 0)) {
      throw new Error("Codex could not confirm the local action's own stdio mount. No prompt was sent.");
    }
  }
  if (privateEnv.length || plan) {
    const rawPolicy = (effectiveConfig as { shell_environment_policy?: unknown } | null)?.shell_environment_policy;
    if (rawPolicy !== undefined && (!rawPolicy || typeof rawPolicy !== "object" || Array.isArray(rawPolicy))) {
      throw new Error("Codex could not confirm its shell environment policy. No prompt was sent.");
    }
    threadConfig.config = { ...threadConfig.config,
      ...extendShellExclusions((rawPolicy ?? {}) as Record<string, unknown>, [...(plan ? ["OPENMAUSBOT_CHATGPT_TOKEN"] : []), ...(authBridge ? PLAN_TOKEN_BRIDGE_ENV : []), ...privateEnv]) };
  }
  if (turn.toolScope !== undefined) {
    const catalog = (effectiveConfig as { mcp_servers?: unknown } | null)?.mcp_servers;
    if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) throw new Error("Codex could not confirm its selected MCP configuration. No prompt was sent.");
    for (const [name, entry] of Object.entries(catalog)) {
      if (entry && typeof entry === "object" && (entry as { enabled?: unknown }).enabled === false) continue;
      const expected = selectedMcp.get(name);
      const actual = entry as { command?: unknown; args?: unknown; env_vars?: unknown; env?: unknown; default_tools_approval_mode?: unknown; tools?: unknown } | null;
      if (!expected || actual?.command !== expected.command
        || JSON.stringify(actual?.args ?? []) !== JSON.stringify(expected.args ?? [])
        || !Array.isArray(actual?.env_vars) || JSON.stringify([...actual.env_vars].sort()) !== JSON.stringify(Object.keys(expected.env).sort())
        || actual.default_tools_approval_mode !== (selectedApprovals.get(name) ?? "prompt")
        || (actual.env != null && (typeof actual.env !== "object" || Array.isArray(actual.env) || Object.keys(actual.env).length > 0))
        || (actual.tools != null && (typeof actual.tools !== "object" || Array.isArray(actual.tools) || Object.keys(actual.tools).length > 0))) {
        throw new Error("Codex has an MCP server outside the selected configuration. Disable native MCP entries for this account before using tool selection. No prompt was sent.");
      }
    }
  }
  // A Codex that did not take the overrides runs nothing for a guest.
  if (shellOff(turn) && !codexShellDisabled(effectiveConfig)) {
    throw new Error(`This Codex could not turn its shell off, so it can't run this turn. Update Codex, or switch this bot to Claude.${turn.confinedWhy ? ` ${turn.confinedWhy}` : ""}`);
  }
}
