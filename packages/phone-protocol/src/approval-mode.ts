/** The approval levels exposed by the app. Ask/Edits/Auto pass through a
 * provider's mode; Full answers residual prompts; Custom applies the bot's
 * harness-owned Routine policy, with Codex's config.toml policy as its legacy
 * fallback. The order is the order the selector shows. */
export const APPROVAL_MODES = ["ask", "edits", "auto", "full", "custom"] as const;

export type ApprovalMode = (typeof APPROVAL_MODES)[number];

/** Whether work at `level` lets nothing through that `limit` would stop; "custom" is comparable only to itself. */
export const levelWithin = (level: ApprovalMode, limit: ApprovalMode): boolean =>
  level === limit || (level !== "custom" && limit !== "custom" && APPROVAL_MODES.indexOf(level) < APPROVAL_MODES.indexOf(limit));

/** Only providers with an implemented permission mapping may expose a level.
 * `edits` (auto-accept edits) exists where the engine has such a mode:
 * Claude and Grok (SuperGrok) `acceptEdits`, Antigravity `auto_edit`, Qwen `auto-edit`,
 * Gemini `auto_edit`, Hermes `accept_edits`, and GitHub Copilot a session rule
 * that approves file edits. Codex's Ask already runs
 * `workspace-write`, so an edits level would change nothing there. Full
 * access, the default level, runs on every engine: in the engine's own most
 * permissive mode, or, where it has none, with the harness answering the
 * permission requests it leaves (the chat-completions family, ACP agents such
 * as Kimi, Pi's computer confirms). */
export function supportsApprovalMode(driverKind: string | undefined, mode: ApprovalMode): boolean {
  // Custom is a harness policy now, so every engine gets the same Routine rules. Codex's
  // provider-owned config.toml policy remains the fallback when no harness policy is set.
  if (mode === "custom") return true;
  if (mode === "edits") return ["claudeAgent", "grokAgent", "antigravityAgent", "qwenAgent", "geminiAgent", "hermesAgent", "copilotAgent"].includes(driverKind ?? "");
  return true;
}

/** Whether switching engines must first drop this level to Ask. A Custom
 * grant's rules belong to one provider's tool semantics, so it never crosses
 * engines; Full carries silently to any engine; Auto-accept edits stops at an
 * engine without it.
 * Adapted from tahodev's provider-switch guard. */
export function modelSwitchNeedsAsk(
  mode: ApprovalMode,
  fromDriver: string | undefined,
  toDriver: string | undefined,
): boolean {
  return !supportsApprovalMode(toDriver, mode) || (mode === "custom" && fromDriver !== toDriver);
}

export function hasNativeAutoReview(driverKind: string | undefined): boolean {
  // Qwen Code's `--approval-mode auto` is an LLM classifier that approves
  // safe actions and blocks risky ones — a reviewer, not a rubber stamp.
  // dsh's session model reviews requests to leave workspace-write and sends denials to the user.
  // Antigravity's `auto` session mode reviews actions natively; older runtimes fail closed to `default`.
  // GitHub Copilot's `assisted` mode asks one of its own models about each action, and the person when that says no.
  return ["codex", "claudeAgent", "antigravityAgent", "grokAgent", "grokBuild", "qwenAgent", "deepseekAgent", "copilotAgent"].includes(driverKind ?? "");
}

const APPROVAL_RANK: Record<ApprovalMode, number> = { ask: 0, edits: 1, auto: 2, full: 3, custom: 4 };

export interface ApprovalFields {
  approvalMode?: ApprovalMode;
  autoApprove?: boolean;
  alwaysAllow?: string[];
}

export function threadApproval(thread: ApprovalFields, bot: ApprovalFields): ApprovalFields {
  return {
    approvalMode: thread.approvalMode ?? (thread.autoApprove === undefined ? bot.approvalMode : undefined),
    autoApprove: thread.autoApprove ?? bot.autoApprove,
    alwaysAllow: structuredClone(thread.alwaysAllow ?? bot.alwaysAllow),
  };
}

export function approvalModeWidens(from: ApprovalMode, to: ApprovalMode): boolean {
  return APPROVAL_RANK[to] > APPROVAL_RANK[from];
}

export function isApprovalMode(value: unknown): value is ApprovalMode {
  return typeof value === "string" && (APPROVAL_MODES as readonly string[]).includes(value);
}

/** The level a bot or conversation runs at until a person picks one: Full
 * access, as in t3code (its DEFAULT_RUNTIME_MODE). Each provider maps it to
 * its own most permissive mode; a real question or a missing credential
 * still reaches a person. */
export const DEFAULT_APPROVAL_MODE: ApprovalMode = "full";

let defaultApprovalMode: ApprovalMode = DEFAULT_APPROVAL_MODE;

/** On a shared company workspace Full access comes only from the operator's
 * own policy, so its server makes Ask the default once, at startup. */
export function setDefaultApprovalMode(mode: ApprovalMode): void {
  defaultApprovalMode = mode;
}

/** An unset level runs at the default, the pre-approvalMode Auto bit reads as
 * safe Auto, and an unknown persisted value fails closed to Ask. */
export function approvalModeFor(bot: {
  approvalMode?: unknown;
  autoApprove?: unknown;
  /** Server-only two-phase grant marker. Until Electron confirms it, the
   * stored elevated selection is deliberately executable only as Ask. */
  approvalGrant?: unknown;
  threadId?: string;
}): ApprovalMode {
  const grant = bot.approvalGrant;
  const otherThread = grant && typeof grant === "object" && "threadOnly" in grant && grant.threadOnly === true &&
    "threadId" in grant && typeof grant.threadId === "string" && typeof bot.threadId === "string" && grant.threadId !== bot.threadId;
  if (grant && !otherThread) return "ask";
  if (isApprovalMode(bot.approvalMode)) return bot.approvalMode;
  if (bot.autoApprove === true) return "auto";
  return bot.approvalMode === undefined ? defaultApprovalMode : "ask";
}

/** A private late-grant recovery may revoke an elevated mode even after a
 * turn began. It can only move to the fail-closed Ask mode, and it also stops
 * the running turn, which a native engine would otherwise finish elevated. */
export function isEmergencyApprovalDowngrade(
  current: ApprovalMode,
  next: ApprovalMode,
): boolean {
  return next === "ask" && (current === "full" || current === "custom");
}

/** The level a thread takes when it moves back onto its bot's model and its own level would need
 * confirming on that engine: the bot's own saved level there, instead of Ask. Null (Ask, as before)
 * when the bot's level is Ask, still a pending grant, or one the engine does not implement. A
 * thread-only grant belongs to its one thread, so it is not the bot's level. */
export function botLevelOnItsEngine(
  bot: { approvalMode?: unknown; autoApprove?: unknown; approvalGrant?: { threadOnly?: true } | null; alwaysAllow?: string[] },
  driverKind: string | undefined,
): { approvalMode: ApprovalMode; autoApprove: boolean; alwaysAllow: string[] } | null {
  const mode = approvalModeFor({ approvalMode: bot.approvalMode, autoApprove: bot.autoApprove, approvalGrant: bot.approvalGrant?.threadOnly ? undefined : bot.approvalGrant });
  if (mode === "ask" || !supportsApprovalMode(driverKind, mode)) return null;
  return { approvalMode: mode, autoApprove: mode === "auto", alwaysAllow: [...(bot.alwaysAllow ?? [])] };
}
