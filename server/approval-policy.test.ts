import { describe, expect, it } from "vitest";

import { parseApprovalPolicy, type ApprovalPolicy } from "../shared/approval-policy.ts";
import { activeApprovalPolicyFor, evaluateApprovalPolicy } from "./approval-policy.ts";

const routine: ApprovalPolicy = { version: 1, preset: "routine", rules: [] };
const check = (command: string) => evaluateApprovalPolicy(routine, { tool: "Bash", command, shell: true });

describe("approval policy parsing", () => {
  it("accepts a portable routine policy with shell and tool rules", () => {
    expect(parseApprovalPolicy({
      preset: "routine",
      rules: [
        { kind: "shell", command: "pnpm test", decision: "allow" },
        { kind: "tool", tool: "mcp__supabase__apply_migration", decision: "forbid" },
      ],
    })).toEqual({
      ok: true,
      policy: {
        version: 1,
        preset: "routine",
        rules: [
          { kind: "shell", command: "pnpm test", decision: "allow" },
          { kind: "tool", tool: "mcp__supabase__apply_migration", decision: "forbid" },
        ],
      },
    });
  });

  it("clears with null and rejects shell syntax a rule cannot read exactly", () => {
    expect(parseApprovalPolicy(null)).toEqual({ ok: true });
    expect(parseApprovalPolicy({ rules: [{ kind: "shell", command: "pnpm test && rm -rf build", decision: "allow" }] })).toMatchObject({ ok: false });
    expect(parseApprovalPolicy({ rules: [{ kind: "shell", command: "VN=1 pnpm test", decision: "allow" }] })).toMatchObject({ ok: false });
    expect(parseApprovalPolicy({ rules: [{ kind: "tool", tool: "bad name", decision: "allow" }] })).toMatchObject({ ok: false });
  });
});

describe("active approval policy", () => {
  it("uses the harness Routine policy on every non-Codex custom engine", () => {
    expect(activeApprovalPolicyFor({ approvalMode: "custom", driverKind: "claudeAgent" })).toEqual(routine);
    expect(activeApprovalPolicyFor({ approvalMode: "custom", driverKind: "openai-compat" })).toEqual(routine);
  });

  it("keeps Codex config.toml Custom when no harness policy is set, and uses one when set", () => {
    expect(activeApprovalPolicyFor({ approvalMode: "custom", driverKind: "codex" })).toBeNull();
    const policy: ApprovalPolicy = { version: 1, preset: "routine", rules: [{ kind: "tool", tool: "skill_manage", decision: "allow" }] };
    expect(activeApprovalPolicyFor({ approvalMode: "custom", driverKind: "codex", policy })).toBe(policy);
    expect(activeApprovalPolicyFor({ approvalMode: "full", driverKind: "claudeAgent", policy })).toBeNull();
  });
});

describe("Routine shell decisions", () => {
  it.each([
    "pnpm test",
    "pnpm run lint",
    "npm run typecheck",
    "pnpm exec vitest run server/approval-policy.test.ts",
    "vitest run",
    "tsc --noEmit",
    "git status --short",
    "git diff -- server/index.ts",
    "git log -5",
    "git branch --show-current",
    "rg approval src",
    "cat README.md",
  ])("allows routine command %s", (command) => {
    expect(check(command)).toMatchObject({ decision: "allow" });
  });

  it.each([
    "rm -rf build",
    "git push origin main --force",
    "git push origin feature",
    "git branch -D main",
    "cat .env",
    "cat /etc/passwd",
    "npm run deploy",
    "pnpm test && rm -rf build",
    "echo $(rm -rf build)",
  ])("asks a person for %s", (command) => {
    expect(check(command)).toMatchObject({ decision: "prompt" });
  });
});

describe("Routine tool decisions and explicit rules", () => {
  it("allows reviewed read-only tools and asks for unknown or risky MCP tools", () => {
    expect(evaluateApprovalPolicy(routine, { tool: "list_bots" })).toMatchObject({ decision: "allow" });
    expect(evaluateApprovalPolicy(routine, { tool: "mcp__agents__list_bots" })).toMatchObject({ decision: "allow" });
    expect(evaluateApprovalPolicy(routine, { tool: "mcp__supabase__apply_migration" })).toMatchObject({ decision: "prompt" });
  });

  it("lets a bot's own rules override the preset, with forbid and safety guards winning", () => {
    const policy: ApprovalPolicy = {
      version: 1,
      preset: "routine",
      rules: [
        { kind: "tool", tool: "mcp__supabase__apply_migration", decision: "allow" },
        { kind: "tool", tool: "send_email", decision: "forbid" },
      ],
    };
    expect(evaluateApprovalPolicy(policy, { tool: "mcp__supabase__apply_migration" })).toMatchObject({ decision: "allow" });
    expect(evaluateApprovalPolicy(policy, { tool: "send_email" })).toMatchObject({ decision: "forbid" });
    expect(evaluateApprovalPolicy(policy, { tool: "send_email", requiresExplicitApproval: true })).toMatchObject({ decision: "forbid" });
    expect(evaluateApprovalPolicy(policy, { tool: "send_email", summary: "Send an email" })).toMatchObject({ decision: "forbid" });
  });

  it("never auto-allows an explicit sandbox widening, an outbound tool or a question", () => {
    const allowAll: ApprovalPolicy = {
      version: 1,
      preset: "routine",
      rules: [
        { kind: "tool", tool: "skill_manage", decision: "allow" },
        { kind: "tool", tool: "mcp__gmail__send_email", decision: "allow" },
      ],
    };
    expect(evaluateApprovalPolicy(allowAll, { tool: "skill_manage", requiresExplicitApproval: true })).toMatchObject({ decision: "prompt" });
    expect(evaluateApprovalPolicy(allowAll, { tool: "mcp__gmail__send_email", summary: "Send email" })).toMatchObject({ decision: "prompt" });
    expect(evaluateApprovalPolicy(allowAll, { tool: "skill_manage", isQuestion: true })).toMatchObject({ decision: "prompt" });
  });

  it("matches a shell rule by its exact command prefix and lets forbid win over another match", () => {
    const policy: ApprovalPolicy = {
      version: 1,
      preset: "routine",
      rules: [
        { kind: "shell", command: "git push origin feature", decision: "allow" },
        { kind: "shell", command: "git push", decision: "forbid" },
      ],
    };
    expect(evaluateApprovalPolicy(policy, { tool: "Bash", command: "git push origin feature", shell: true })).toMatchObject({ decision: "forbid" });
  });
});
