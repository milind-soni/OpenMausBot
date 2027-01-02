import type { ProviderAdapter } from "./contracts.ts";
import { approvalModeFor, isApprovalMode } from "../shared/approval-mode.ts";
import { parseToolsOff } from "../shared/tool-groups.ts";
import { sameModelSelection } from "../shared/thread-model.ts";
import { recoveryCapabilityProblem, recoveryUseForBot, supportsWorkspaceFiles, type RecoveryBotLike, type RecoveryUse } from "../shared/recovery-compatibility.ts";
import { offeredEffortLevels, type ModelSelection } from "../shared/wire.ts";

export { recoveryUseForBot };

type Engine = { driverKind: string; capabilities: ProviderAdapter["capabilities"] };
type Backup = ModelSelection;

/** The backups a bot's turn tries, in order, when its AI provably never started it: the bot's own list, which needs no
 * switch, or else the installation's one backup while Automatic recovery is on. */
export function startupBackups(bot: { fallback?: Backup[] }, recovery?: { enabled: boolean; backup?: Backup }): Backup[] {
  if (bot.fallback?.length) return bot.fallback;
  return recovery?.enabled && recovery.backup ? [recovery.backup] : [];
}

/** Every backup a limited bot may be moved to: its own list, then the installation's one backup, which counts only
 * while Automatic recovery is on (the backup stays saved while it is off). */
export function chosenBackups(bot: { fallback?: Backup[] } | null | undefined, recovery?: { enabled: boolean; backup?: Backup }): Backup[] {
  return [...(bot?.fallback ?? []), ...(recovery?.enabled && recovery.backup ? [recovery.backup] : [])];
}

/** A backup as `engine` takes it now: a saved reasoning level or variant the AI no longer offers is left to its default,
 * so the switch to the backup is not refused for a setting the person chose while it was offered. */
export function withOfferedReasoning(backup: Backup, engine: (Parameters<typeof offeredEffortLevels>[0] & { capabilities?: { modelVariants?: boolean } }) | undefined): Backup {
  if (!engine || (backup.effort === undefined && backup.variant === undefined)) return backup;
  const { effort, variant, ...rest } = backup;
  if (effort !== undefined && offeredEffortLevels(engine, backup.model).includes(effort)) return { ...rest, effort };
  if (variant !== undefined && engine.capabilities?.modelVariants === true) return { ...rest, variant };
  return rest;
}

/** An automatic switch must not strand the task without its tools or move its filesystem to another machine. A USB
 * phone is not one of those tools: only Codex and Pi drive one, Claude offers it on every desktop, and no Cloud has a
 * USB port, so counting it left a limited Claude bot with no backup but those two. */
export function recoveryCapabilityError(from: Engine, to: Engine, use?: RecoveryUse): string | undefined {
  const problem = recoveryCapabilityProblem(from, to, use);
  if (problem === "workspace") {
    return supportsWorkspaceFiles(to.driverKind)
      ? "This AI can't keep a project folder (chat-only model), so a backup that works in files can't take over."
      : "This backup can't continue work in the same project folder (chat-only model).";
  }
  if (problem === "tools") return "This backup can't continue work: it lacks this AI's tools or attachments.";
}

/** Eligibility is recomputed after each refusal, so positions in the previous list may now belong to other providers. */
export function untriedBackups(backups: Backup[], current: Backup, attempted: Backup[] = [],
  givesWay?: (candidate: Backup) => string | null | undefined): Backup[] {
  const tried = [...attempted, current];
  return backups.filter(candidate => !tried.some(
    attempt => attempt.instanceId === candidate.instanceId && attempt.model === candidate.model,
  ) && !givesWay?.(candidate));
}

export function recoveryAttempts(previous: Backup[] = [], failed: Backup, selected: Backup): Backup[] {
  return [...previous, failed, selected];
}

export function waitForStartupAck(backups: Backup[], current: Backup, attempted?: Backup[]): boolean {
  return attempted?.length ? untriedBackups(backups, current, attempted).length > 0 : backups.length > 0;
}

export function projectTurnBot<T extends { modelSelection: Backup }>(
  attempted: Backup[] | undefined, restore: () => void, project: () => T | null,
): T | null {
  const selected = attempted?.at(-1);
  if (!selected) restore();
  const bot = project();
  if (selected && bot && !sameModelSelection(bot.modelSelection, selected)) {
    throw Object.assign(new Error("The thread’s model changed before recovery could start."), { status: 409 });
  }
  return bot;
}

export function fallbackRecoveryUse(body: Record<string, unknown>, existingBot: RecoveryBotLike | null | undefined, requestedComputer: string | null | undefined): RecoveryUse {
  const approvalMode = isApprovalMode(body.approvalMode) ? body.approvalMode
    : body.approvalMode === undefined && typeof body.autoApprove === "boolean" ? (body.autoApprove ? "auto" : "ask")
      : approvalModeFor(existingBot ?? {});
  return recoveryUseForBot({
    approvalMode,
    computer: requestedComputer,
    browser: typeof body.browser === "boolean" ? body.browser : existingBot?.browser,
    composio: typeof body.composio === "boolean" ? body.composio : existingBot?.composio,
    toolsOff: body.toolsOff !== undefined
      ? (parseToolsOff(body.toolsOff === null ? [] : body.toolsOff) ?? existingBot?.toolsOff)
      : existingBot?.toolsOff,
    toolScope: body.toolScope !== undefined ? (body.toolScope === null ? undefined : body.toolScope) : existingBot?.toolScope,
  });
}
