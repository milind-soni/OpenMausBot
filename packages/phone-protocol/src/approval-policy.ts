export type ApprovalPolicyDecision = "allow" | "prompt" | "forbid";

export type ApprovalPolicyRule =
  | { kind: "shell"; command: string; decision: ApprovalPolicyDecision }
  | { kind: "tool"; tool: string; decision: ApprovalPolicyDecision };

export interface ApprovalPolicy {
  version: 1;
  preset: "routine";
  rules: ApprovalPolicyRule[];
}

export interface ApprovalPolicyFields {
  /** Optional harness-owned rules used by Custom approval. */
  approvalPolicy?: ApprovalPolicy;
}

export const MAX_APPROVAL_POLICY_RULES = 50;

const CONTROL = /[\p{Cc}\p{Cs}]/u;
const SHELL_META = /[;&|<>()$`{}\x5b\x5d*?~\\\n\r'"]/;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const TOOL_NAME = /^[A-Za-z0-9_.:/-]+$/;

/** A rule owns a simple command prefix. Complex shell syntax stays a person's decision. */
export function approvalPolicyCommandTokens(command: string): string[] | null {
  const text = command.trim();
  if (!text || text.length > 2048 || CONTROL.test(text) || SHELL_META.test(text)) return null;
  const tokens = text.split(/\s+/);
  if (tokens.length > 32 || tokens.some((token) => !token || token.length > 512 || ENV_ASSIGNMENT.test(token))) return null;
  return tokens;
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseApprovalPolicy(raw: unknown): { ok: true; policy?: ApprovalPolicy } | { ok: false; error: string } {
  if (raw === null || raw === undefined) return { ok: true };
  if (!plainRecord(raw)) return { ok: false, error: "approvalPolicy must be an object or null" };
  if (Object.keys(raw).some((key) => !["version", "preset", "rules"].includes(key))) {
    return { ok: false, error: "approvalPolicy contains an unknown field" };
  }
  if (raw.version !== undefined && raw.version !== 1) return { ok: false, error: "approvalPolicy.version must be 1" };
  if (raw.preset !== undefined && raw.preset !== "routine") return { ok: false, error: 'approvalPolicy.preset must be "routine"' };
  if (raw.rules !== undefined && !Array.isArray(raw.rules)) return { ok: false, error: "approvalPolicy.rules must be an array" };
  const input = (raw.rules ?? []) as unknown[];
  if (input.length > MAX_APPROVAL_POLICY_RULES) {
    return { ok: false, error: `approvalPolicy.rules may contain at most ${MAX_APPROVAL_POLICY_RULES} rules` };
  }
  const rules: ApprovalPolicyRule[] = [];
  for (const [index, item] of input.entries()) {
    const at = `approvalPolicy.rules[${index}]`;
    if (!plainRecord(item)) return { ok: false, error: `${at} must be an object` };
    const decision = item.decision;
    if (decision !== "allow" && decision !== "prompt" && decision !== "forbid") {
      return { ok: false, error: `${at}.decision must be allow, prompt or forbid` };
    }
    if (item.kind === "shell") {
      if (Object.keys(item).some((key) => !["kind", "command", "decision"].includes(key))) {
        return { ok: false, error: `${at} contains an unknown field` };
      }
      if (typeof item.command !== "string") return { ok: false, error: `${at}.command must be a string` };
      const tokens = approvalPolicyCommandTokens(item.command);
      if (!tokens) {
        return { ok: false, error: `${at}.command must be one simple command prefix without shell metacharacters` };
      }
      rules.push({ kind: "shell", command: tokens.join(" "), decision });
      continue;
    }
    if (item.kind === "tool") {
      if (Object.keys(item).some((key) => !["kind", "tool", "decision"].includes(key))) {
        return { ok: false, error: `${at} contains an unknown field` };
      }
      if (typeof item.tool !== "string") return { ok: false, error: `${at}.tool must be a string` };
      const tool = item.tool.trim();
      if (!tool || tool.length > 128 || !TOOL_NAME.test(tool)) {
        return { ok: false, error: `${at}.tool must be one exact tool name, at most 128 characters` };
      }
      rules.push({ kind: "tool", tool, decision });
      continue;
    }
    return { ok: false, error: `${at}.kind must be shell or tool` };
  }
  return { ok: true, policy: { version: 1, preset: "routine", rules } };
}
