import type { ApprovalMode } from "../shared/approval-mode.ts";
import {
  approvalPolicyCommandTokens,
  parseApprovalPolicy,
  type ApprovalPolicy,
  type ApprovalPolicyDecision,
  type ApprovalPolicyRule,
} from "../shared/approval-policy.ts";
import { isOutboundTool } from "../shared/outbound.ts";
import { READ_ONLY_AGENT_TOOL_NAMES } from "./agent-tool-policy.ts";

export interface ApprovalPolicyRequest {
  tool: string;
  summary?: string;
  command?: string;
  shell?: boolean;
  requiresExplicitApproval?: boolean;
  isQuestion?: boolean;
}

export interface ApprovalPolicyResult {
  decision: ApprovalPolicyDecision;
  rule: string;
}

const ROUTINE_POLICY: ApprovalPolicy = { version: 1, preset: "routine", rules: [] };

const SAFE_PACKAGE_SCRIPTS = new Set([
  "test", "typecheck", "lint", "check:layers", "check:contrast", "check:electron", "i18n:check",
]);
const SAFE_EXEC_TOOLS = new Set(["vitest", "tsc", "oxlint"]);
const READ_ONLY_SHELL = new Set(["ls", "pwd", "rg", "grep", "cat", "head", "tail"]);
const SHELL_TOOL_NAMES = new Set([
  "bash", "shell", "shell_command", "exec_command", "run_shell_command", "terminal", "command", "vm_exec",
]);
const ROUTINE_READ_TOOLS = new Set([
  ...READ_ONLY_AGENT_TOOL_NAMES,
  "read", "glob", "grep", "list", "list_dir", "list_files", "view", "search_files",
]);
const SENSITIVE_PATH = /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.ssh|id_rsa|id_ed25519|credentials?(?:\.[^/]*)?|secrets?(?:\.[^/]*)?|password(?:\.[^/]*)?|private[_-]?key(?:\.[^/]*)?|token(?:\.[^/]*)?)$/i;

function bareToolName(tool: string): string {
  return tool.replace(/^mcp__.+?__/, "").replace(/^(?:agents__|agents_)/, "").toLowerCase();
}

function toolRuleMatches(rule: Extract<ApprovalPolicyRule, { kind: "tool" }>, request: ApprovalPolicyRequest): boolean {
  const exact = request.tool.trim().toLowerCase();
  const wanted = rule.tool.trim().toLowerCase();
  return wanted === exact || wanted === bareToolName(request.tool);
}

function shellRuleMatches(rule: Extract<ApprovalPolicyRule, { kind: "shell" }>, tokens: string[]): boolean {
  const prefix = approvalPolicyCommandTokens(rule.command);
  if (!prefix || prefix.length > tokens.length) return false;
  return prefix.every((token, index) => token.toLowerCase() === tokens[index]!.toLowerCase());
}

function decisionOf(rules: ApprovalPolicyRule[], request: ApprovalPolicyRequest, tokens: string[] | null): ApprovalPolicyRule | null {
  const matches = rules.filter((rule) => rule.kind === "shell"
    ? Boolean(request.shell && tokens && shellRuleMatches(rule, tokens))
    : toolRuleMatches(rule, request));
  return matches.find((rule) => rule.decision === "forbid") ?? matches[0] ?? null;
}

function ruleName(rule: ApprovalPolicyRule): string {
  return rule.kind === "shell" ? `custom:shell:${rule.command}` : `custom:tool:${rule.tool}`;
}

function safeReadArguments(args: string[]): boolean {
  return args.every((arg) => {
    if (SENSITIVE_PATH.test(arg.toLowerCase())) return false;
    return !arg.startsWith("/") && !arg.startsWith("~") && !arg.includes("..");
  });
}

function packageScript(args: string[]): string | undefined {
  const first = args[0]?.toLowerCase();
  return first === "run" || first === "run-script" ? args[1]?.toLowerCase() : first;
}

function routineShell(tokens: string[]): ApprovalPolicyResult {
  const program = tokens[0]!.toLowerCase();
  const args = tokens.slice(1).map((token) => token.toLowerCase());
  if (program === "npm" || program === "pnpm") {
    const script = packageScript(args);
    if (script && SAFE_PACKAGE_SCRIPTS.has(script)) return { decision: "allow", rule: `routine:shell:${program} ${script}` };
    if (args[0] === "exec" && SAFE_EXEC_TOOLS.has(args[1] ?? "")) return { decision: "allow", rule: `routine:shell:${program} exec ${args[1]}` };
    if (program === "pnpm" && SAFE_EXEC_TOOLS.has(args[0] ?? "")) return { decision: "allow", rule: `routine:shell:pnpm ${args[0]}` };
    return { decision: "prompt", rule: `routine:shell:${program}` };
  }
  if (program === "npx" && SAFE_EXEC_TOOLS.has(args[0] ?? "")) return { decision: "allow", rule: `routine:shell:npx ${args[0]}` };
  if (SAFE_EXEC_TOOLS.has(program)) return { decision: "allow", rule: `routine:shell:${program}` };
  if (program === "git") {
    const sub = args[0] ?? "";
    if (["status", "diff", "log", "show", "rev-parse", "blame", "grep"].includes(sub)) {
      return { decision: "allow", rule: `routine:shell:git ${sub}` };
    }
    if (sub === "branch" && (args.length === 1 || args.slice(1).every((arg) => ["--show-current", "-a", "--all", "-r", "--remotes", "--list", "-v", "-vv", "--verbose"].includes(arg)))) {
      return { decision: "allow", rule: "routine:shell:git branch" };
    }
    return { decision: "prompt", rule: `routine:shell:git ${sub || "command"}` };
  }
  if (program === "pwd" && args.length === 0) return { decision: "allow", rule: "routine:shell:pwd" };
  if (READ_ONLY_SHELL.has(program) && safeReadArguments(args)) return { decision: "allow", rule: `routine:shell:${program}` };
  return { decision: "prompt", rule: `routine:shell:${program}` };
}

/** The rule set that travels with a bot. Codex's existing config.toml Custom mode stays provider-owned unless
 * the bot has an explicit harness policy. */
export function activeApprovalPolicyFor(input: {
  approvalMode: ApprovalMode;
  driverKind?: string;
  policy?: ApprovalPolicy;
}): ApprovalPolicy | null {
  if (input.approvalMode !== "custom") return null;
  if (input.policy) return input.policy;
  if (input.driverKind === "codex") return null;
  return ROUTINE_POLICY;
}

export function normalizeApprovalPolicyField(bot: { approvalPolicy?: unknown }): boolean {
  if (bot.approvalPolicy === undefined) return false;
  const parsed = parseApprovalPolicy(bot.approvalPolicy);
  if (!parsed.ok || !parsed.policy) {
    delete bot.approvalPolicy;
    return true;
  }
  if (JSON.stringify(parsed.policy) === JSON.stringify(bot.approvalPolicy)) return false;
  bot.approvalPolicy = parsed.policy;
  return true;
}

export function evaluateApprovalPolicy(policy: ApprovalPolicy, request: ApprovalPolicyRequest): ApprovalPolicyResult {
  if (request.isQuestion) return { decision: "prompt", rule: "question" };
  const shell = request.shell === true || SHELL_TOOL_NAMES.has(bareToolName(request.tool));
  const tokens = request.command ? approvalPolicyCommandTokens(request.command) : null;
  const matched = decisionOf(policy.rules, { ...request, shell }, tokens);
  if (matched?.decision === "forbid") return { decision: "forbid", rule: ruleName(matched) };
  if (request.requiresExplicitApproval) return { decision: "prompt", rule: "explicit-approval" };
  if (isOutboundTool(request.tool, request.summary)) return { decision: "prompt", rule: "outbound" };
  if (matched) return { decision: matched.decision, rule: ruleName(matched) };
  if (policy.preset === "routine") {
    if (shell) {
      if (!tokens) return { decision: "prompt", rule: "routine:unparsed-shell" };
      return routineShell(tokens);
    }
    if (ROUTINE_READ_TOOLS.has(bareToolName(request.tool))) return { decision: "allow", rule: "routine:read-tool" };
    return { decision: "prompt", rule: "routine:tool" };
  }
  return { decision: "prompt", rule: "default" };
}
