// Routines and runs as routines.json holds them, read back into the shapes RoutineManager works with: anything a hand
// edit or an older version left out of range is dropped, never trusted.
import { z } from "zod";

import type { RoutineRequestOperation } from "../shared/routine-request.ts";
import { canPauseAfterFiring, ROUTINE_CHECK_APPS, ROUTINE_CHECKS, type RoutineCheck, type RoutineCheckAccounts, type RoutineCheckApp, type RoutineScript, type RoutineScriptRun } from "../shared/routines.ts";
import { isEffortLevel, type ModelSelection } from "../shared/wire.ts";
import { isModelVariant } from "./contracts.ts";
import { ROUTINE_PARTS, type PartPair, type RoutinePart } from "./package-parts.ts";
import { loadCheckRunTimes } from "./routine-check-pacing.ts"; import { loadAttachments, loadMaxAiRunsPerDay, loadTimeoutMinutes } from "./routine-attachments.ts";
import { routineComputer } from "./routine-computer.ts";
import { cleanRoutineBots } from "./routine-lanes.ts";
import { isRoutineHoldCause } from "./routine-holds.ts";
import { routinePushLine } from "./routine-push-line.ts";
import { MAX_DATE_MS } from "./routine-intervals.ts";
import { loadSchedule } from "./routine-schedules.ts";
import { clearScriptArgs, loadScriptArgs, spentScriptArgsLine } from "./routine-run-args.ts";
import { savedResume, scriptResultSchema, SCRIPT_USES_MAX } from "./routine-script.ts";
import { loadSkips } from "./routine-skips.ts";
import { loadWakeRetries } from "./routine-wake-retry.ts";
import type { Routine, RoutineGoalStatus, RoutinePackageStamp, RoutineRequestCommit, RoutineRequestReceipt, RoutineRun, RoutineTarget } from "./routines.ts";

const persistedSourceThreadId = z.string().trim().min(1).optional().catch(undefined);

const HASH = /^[a-f0-9]{64}$/;
/** The hash a saved script that can't be read is given: no code has it. */
const UNREADABLE_SCRIPT = "0".repeat(64);
export function loadInstalledPackage(value: unknown): RoutinePackageStamp | undefined {
  if (!value || typeof value !== "object") return undefined;
  const stamp = value as Partial<RoutinePackageStamp>;
  if (typeof stamp.installId !== "string" || !/^[a-f0-9]{32}$/.test(stamp.installId) || typeof stamp.key !== "string" || !stamp.key || stamp.key.length > 80) return undefined;
  const parts = stamp.parts as Record<string, Partial<PartPair>> | undefined;
  if (!parts || typeof parts !== "object" || !ROUTINE_PARTS.every((part) => HASH.test(String(parts[part]?.r)) && HASH.test(String(parts[part]?.w)))) return undefined;
  return {
    installId: stamp.installId,
    key: stamp.key,
    parts: Object.fromEntries(ROUTINE_PARTS.map((part) => [part, { r: parts[part]!.r!, w: parts[part]!.w! }])) as Record<RoutinePart, PartPair>,
  };
}

function loadTarget(value: unknown): RoutineTarget {
  return value === "room-goal" || value === "room-message" ? value : "bot";
}

const ROUTINE_GOAL_STATUSES = new Set<RoutineGoalStatus>([
  "completed",
  "needs-input",
  "blocked",
  "limit-reached",
  "paused",
  "stopped",
  "failed",
]);

function loadGoalStatus(value: unknown, target: RoutineTarget): RoutineGoalStatus | undefined {
  return target === "room-goal" && typeof value === "string" && ROUTINE_GOAL_STATUSES.has(value as RoutineGoalStatus)
    ? value as RoutineGoalStatus
    : undefined;
}

function loadGroupId(value: unknown, target: RoutineTarget): string | undefined {
  if (target === "bot" || typeof value !== "string") return undefined;
  return value.trim() || undefined;
}

/** Known checks, each once, in their own order; undefined when none. */
export function loadChecks(value: unknown): RoutineCheck[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const checks = ROUTINE_CHECKS.filter((check) => value.includes(check));
  return checks.length ? checks : undefined;
}

/** A connected account's id, as Composio names one. */
export const CHECK_ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const savedSignedOut = z.array(z.object({
  app: z.string().min(1).max(128), name: z.string().min(1).max(200), at: z.number().int().min(0).max(MAX_DATE_MS),
  account: z.string().regex(CHECK_ACCOUNT_ID).optional().catch(undefined),
})).min(1).max(50).optional().catch(undefined);
/** The check that reads each app. */
const CHECK_OF: Record<RoutineCheckApp, RoutineCheck> = { gmail: "mail", outlook: "mail", googlecalendar: "calendar" };

/** Whether a routine's account choice is one it may be given: per known app, one connected account's id. */
export function checkAccountsShape(value: unknown): value is RoutineCheckAccounts {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(([app, id]) => (ROUTINE_CHECK_APPS as readonly string[]).includes(app) && typeof id === "string" && CHECK_ACCOUNT_ID.test(id));
}

/** The account choices of the apps these checks read, each a well-formed id; undefined when none is left. */
export function loadCheckAccounts(value: unknown, checks: readonly RoutineCheck[] | undefined): RoutineCheckAccounts | undefined {
  if (!checks?.length || !value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const kept = ROUTINE_CHECK_APPS.flatMap((app) => {
    const id = Object.hasOwn(raw, app) ? raw[app] : undefined;
    return typeof id === "string" && CHECK_ACCOUNT_ID.test(id) && checks.includes(CHECK_OF[app]) ? [[app, id] as const] : [];
  });
  return kept.length ? Object.fromEntries(kept) : undefined;
}

/** A routine's checks, their accounts, access and delivery as it may hold them; a field out of range is left out. */
export function withCheckFields<T extends Pick<Routine, "target" | "checks" | "accounts" | "access" | "deliver">>(routine: T): T {
  const checks = routine.target === "bot" ? loadChecks(routine.checks) : undefined;
  const clean = { ...routine, checks, accounts: loadCheckAccounts(routine.accounts, checks),
    access: routine.access === "read-and-draft" ? "read-and-draft" as const : undefined,
    deliver: routine.target === "bot" && routine.deliver === "brief" ? "brief" as const : undefined };
  return withoutUndefined(clean, ["checks", "accounts", "access", "deliver"]);
}

const instant = (value: unknown): number | undefined =>
  Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_DATE_MS ? value as number : undefined;

function withoutUndefined<T extends object>(record: T, keys: ReadonlyArray<keyof T>): T {
  for (const key of keys) if (record[key] === undefined) delete record[key];
  // V8 keeps an object that lost a field in its slow form; every list copies each run again, so hand out a fresh one.
  return { ...record };
}

/** Null when its schedule cannot load: the caller keeps it on disk, unscheduled. */
export function loadModelSelection(value: unknown): ModelSelection | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { instanceId, model, effort, variant } = value as Record<keyof ModelSelection, unknown>;
  if (typeof instanceId !== "string" || !instanceId.trim() || typeof model !== "string" || !model.trim()) return undefined;
  if (effort !== undefined && (!isEffortLevel(effort) || variant !== undefined)) return undefined;
  if (variant !== undefined && !isModelVariant(variant)) return undefined;
  return { instanceId: instanceId.trim(), model: model.trim(), ...(effort === undefined ? {} : { effort }), ...(variant === undefined ? {} : { variant }) };
}

export function loadRoutine(routine: Routine, now: number): Routine | null {
  const schedule = loadSchedule(routine.schedule, now);
  if (!schedule) return null;
  const target = loadTarget(routine.target);
  const loaded: Routine = {
    ...routine,
    schedule,
    target,
    botIds: target === "bot" ? cleanRoutineBots(routine.botId, routine.botIds) : undefined,
    groupId: loadGroupId(routine.groupId, target),
    runOn: routine.runOn ?? "maus",
    useLentComputer: routine.useLentComputer === true ? true : undefined,
    timeoutMinutes: loadTimeoutMinutes(routine.timeoutMinutes),
    maxAiRunsPerDay: loadMaxAiRunsPerDay(routine.maxAiRunsPerDay),
    checkRunTimes: loadCheckRunTimes(routine.checkRunTimes, now),
    attachments: loadAttachments(routine.attachments),
    sourceThreadId: persistedSourceThreadId.parse(routine.sourceThreadId),
    resultsThreadId: persistedSourceThreadId.parse(routine.resultsThreadId),
    lastReportedThreadId: persistedSourceThreadId.parse(routine.lastReportedThreadId),
    overlap: routine.overlap === "queue" ? "queue" : undefined,
    misfire: routine.misfire === "skip" || routine.misfire === "catch_up" ? routine.misfire : undefined,
    catchUpMaxMinutes: routine.misfire !== "skip" && Number.isSafeInteger(routine.catchUpMaxMinutes) && routine.catchUpMaxMinutes! >= 5 && routine.catchUpMaxMinutes! <= 10_080 ? routine.catchUpMaxMinutes : undefined,
    runOnStartup: routine.runOnStartup === true ? true : undefined,
    pauseAfterFiring: routine.pauseAfterFiring === true && canPauseAfterFiring({ target, schedule, deliver: routine.deliver === "brief" ? "brief" : undefined }) ? true : undefined,
    pausedAfterFiringAt: routine.enabled ? undefined : instant(routine.pausedAfterFiringAt),
    pushLine: routinePushLine(routine.pushLine),
    modelSelection: target === "bot" ? loadModelSelection(routine.modelSelection) : undefined,
    skippedRuns: Number.isSafeInteger(routine.skippedRuns) && routine.skippedRuns! > 0 ? routine.skippedRuns : undefined,
    lastSkippedAt: Number.isSafeInteger(routine.lastSkippedAt) && routine.lastSkippedAt! >= 0 && routine.lastSkippedAt! <= MAX_DATE_MS ? routine.lastSkippedAt : undefined,
    installedPackage: loadInstalledPackage(routine.installedPackage),
    checkedAt: instant(routine.checkedAt),
    quietAt: instant(routine.quietAt),
    checkTrouble: typeof routine.checkTrouble === "string" && routine.checkTrouble ? routine.checkTrouble.slice(0, 300) : undefined,
    checkTroubleCode: typeof routine.checkTrouble === "string" && routine.checkTrouble && typeof routine.checkTroubleCode === "string" ? routine.checkTroubleCode.slice(0, 80) : undefined,
    signedOut: savedSignedOut.parse(routine.signedOut),
    wakeAt: instant(routine.wakeAt),
    // A file from before these were kept: a time that moved counts as a change, and a changed script as a chat's.
    editedAt: instant(routine.editedAt) ?? routine.updatedAt,
    scriptFromChat: routine.scriptFromChat === true || (routine.editedAt === undefined && routine.script && routine.updatedAt !== routine.createdAt) ? true : undefined,
    heldFor: isRoutineHoldCause(routine.heldFor) ? routine.heldFor : undefined,
    pausedForFailures: routine.enabled ? undefined : loadFailurePause(routine.pausedForFailures),
    failedInRow: routine.enabled ? loadFailedInRow(routine.failedInRow) : undefined,
    computer: routineComputer(routine.computer, { target, runOn: routine.runOn }),
    script: target === "bot" ? loadScript(routine.script) : undefined,
    scriptRun: target === "bot" && routine.script ? loadScriptRun(routine.scriptRun) : undefined,
  };
  delete loaded.failureStreak;
  delete loaded.noStartStreak;
  return withCheckFields(withoutUndefined(loaded, ["botIds", "maxAiRunsPerDay", "timeoutMinutes", "misfire", "catchUpMaxMinutes", "runOnStartup", "pauseAfterFiring", "pausedAfterFiringAt", "pushLine", "modelSelection", "installedPackage", "checkedAt", "quietAt", "checkTrouble", "checkTroubleCode", "signedOut", "wakeAt", "scriptFromChat", "heldFor", "pausedForFailures", "failedInRow", "computer", "useLentComputer", "script", "scriptRun"]));
}

function loadFailurePause(raw: unknown): Routine["pausedForFailures"] {
  if (!raw || typeof raw !== "object") return undefined;
  const { runs, at, error } = raw as Record<string, unknown>;
  if (!Number.isSafeInteger(runs) || (runs as number) < 1 || instant(at) === undefined || typeof error !== "string") return undefined;
  return { runs: runs as number, at: at as number, error: error.slice(0, 500) };
}

function loadFailedInRow(raw: unknown): Routine["failedInRow"] {
  if (!raw || typeof raw !== "object") return undefined;
  const { runs, at } = raw as Record<string, unknown>;
  return Number.isSafeInteger(runs) && (runs as number) >= 1 && instant(at) !== undefined ? { runs: runs as number, at: at as number } : undefined;
}

const SCRIPT_OUTCOMES = new Set<RoutineScriptRun["outcome"]>(["quiet", "sent", "held", "failed", "done"]);
const count = (value: unknown): number => (Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : 0);

/** A saved script as it was approved: a hand edit to its code no longer matches its hash, and the runner refuses it. A
 * script that can't be read at all stays a script that never matches, so the routine fails where the person sees it
 * instead of starting the AI on every tick. */
function loadScript(value: unknown): RoutineScript | undefined {
  if (value === undefined || value === null) return undefined;
  const script = (typeof value === "object" ? value : {}) as Partial<RoutineScript>;
  const code = typeof script.code === "string" ? script.code : "";
  const uses = Array.isArray(script.uses) ? script.uses.filter((use): use is string => typeof use === "string" && use.length <= 200).slice(0, SCRIPT_USES_MAX) : [];
  const sha256 = code && typeof script.sha256 === "string" && HASH.test(script.sha256) ? script.sha256 : UNREADABLE_SCRIPT;
  return { code, ...(script.args === undefined ? {} : { args: script.args }), sha256, uses };
}

function loadScriptRun(value: unknown): RoutineScriptRun | undefined {
  if (!value || typeof value !== "object") return undefined;
  const run = value as Partial<RoutineScriptRun>;
  const at = instant(run.at);
  if (at === undefined || !SCRIPT_OUTCOMES.has(run.outcome as RoutineScriptRun["outcome"])) return undefined;
  if (run.resume !== undefined && !savedResume.safeParse(run.resume).success) throw new Error("Invalid automation checkpoint");
  const result = scriptResultSchema.safeParse(run.result).data;
  return { ...(result ? { result: result === "pending" && !run.resume ? "unknown" : result } : {}),
    ...(run.resume ? { resume: run.resume } : {}), ...(run.state === undefined ? {} : { state: run.state }), runs: count(run.runs), failures: count(run.failures), outcome: run.outcome!, ...(typeof run.output === "string" ? { output: run.output } : {}), at };
}

export function loadRun(run: RoutineRun, spent: RoutineRun[] = []): RoutineRun {
  const target = loadTarget(run.target);
  const loaded: RoutineRun = {
    ...run,
    scriptResult: scriptResultSchema.safeParse(run.scriptResult).data,
    target,
    goalStatus: loadGoalStatus(run.goalStatus, target),
    groupId: loadGroupId(run.groupId, target),
    runOn: run.runOn ?? "maus",
    useLentComputer: run.useLentComputer === true ? true : undefined,
    timeoutMinutes: loadTimeoutMinutes(run.timeoutMinutes),
    attachments: loadAttachments(run.attachments),
    sourceThreadId: persistedSourceThreadId.parse(run.sourceThreadId),
    resultsThreadId: persistedSourceThreadId.parse(run.resultsThreadId),
    access: run.access === "read-and-draft" ? "read-and-draft" : undefined,
    deliver: run.deliver === "brief" ? "brief" : undefined,
    pushLine: routinePushLine(run.pushLine),
    computer: routineComputer(run.computer, { target, runOn: run.runOn }),
    laneId: typeof run.laneId === "string" && run.laneId.startsWith(run.routineId) && run.laneId.length <= run.routineId.length + 17 ? run.laneId : undefined,
    checkKey: typeof run.checkKey === "string" && /^[\w-]{1,128}$/.test(run.checkKey) ? run.checkKey : undefined,
    busyMs: instant(run.busyMs),
    workedMs: instant(run.workedMs),
    skipped: loadSkips(run.skipped),
    wakeRetries: loadWakeRetries(run.wakeRetries),
    wakeRetryUntil: instant(run.wakeRetryUntil),
    pauseAfterFiringHandled: run.pauseAfterFiringHandled === true ? true : undefined,
    backupRefusals: ["queued", "running", "waiting"].includes(run.status) ? loadBackupRefusals(run.backupRefusals) : undefined,
  };
  if (loaded.event && loaded.eventStarted && loaded.status === "queued" && !loaded.checkKey) Object.assign(loaded, { status: "failed", finishedAt: Date.now(), error: "Event script was interrupted; its side effects may have happened. Inspect before sending a new event id." });
  const args = loadScriptArgs(run);
  if (args.scriptArgsProvided && loaded.status === "queued") { Object.assign(loaded, { status: "failed", finishedAt: Date.now(), error: spentScriptArgsLine(args.scriptArgsStarted === true) }); spent.push(loaded); }
  clearScriptArgs(loaded);
  return withoutUndefined(loaded, ["laneId", "timeoutMinutes", "access", "deliver", "pushLine", "computer", "checkKey", "busyMs", "workedMs", "skipped", "wakeRetries", "wakeRetryUntil", "backupRefusals", "useLentComputer", "pauseAfterFiringHandled"]);
}

const REFUSAL_SCOPES = new Set(["engine", "model", "credits", "signed-out"]);

function loadBackupRefusals(raw: unknown): RoutineRun["backupRefusals"] {
  if (!Array.isArray(raw)) return undefined;
  const loaded: NonNullable<RoutineRun["backupRefusals"]> = [];
  for (const item of raw.slice(0, 8)) {
    if (!item || typeof item !== "object") continue;
    const { selection, scope, driverKind, payPerUse, models } = item as Record<string, unknown>;
    if (!selection || typeof selection !== "object") continue;
    const { instanceId, model } = selection as Record<string, unknown>;
    if (typeof instanceId !== "string" || !instanceId || typeof model !== "string" || !model) continue;
    if (typeof scope !== "string" || !REFUSAL_SCOPES.has(scope)) continue;
    const cleanModels = Array.isArray(models) ? [...new Set(models.filter((m): m is string => typeof m === "string" && m.length > 0))] : [];
    loaded.push({
      selection: { instanceId, model },
      scope: scope as NonNullable<RoutineRun["backupRefusals"]>[number]["scope"],
      ...(typeof driverKind === "string" && driverKind ? { driverKind } : {}),
      ...(payPerUse === true ? { payPerUse: true as const } : {}),
      ...(cleanModels.length ? { models: cleanModels } : {}),
    });
  }
  return loaded.length ? loaded : undefined;
}

const REQUEST_ACTIONS = new Set<RoutineRequestOperation["action"]>(["create", "update", "pause", "resume", "run_now", "delete"]);

/** The applied routine-request receipts routines.json holds, each whole: one with a field out of shape is dropped. */
export function loadRequestReceipts(value: unknown): RoutineRequestReceipt[] {
  if (!Array.isArray(value)) return [];
  return value.filter((receipt): receipt is RoutineRequestReceipt =>
    typeof receipt?.requestId === "string" &&
    typeof receipt?.messageId === "string" &&
    typeof receipt?.botId === "string" &&
    typeof receipt?.threadId === "string" &&
    REQUEST_ACTIONS.has(receipt?.action) &&
    (receipt.restoredId === undefined || (receipt.action === "delete" && Array.isArray(receipt.previousBotIds) &&
      typeof receipt.restoredId === "string" && receipt.restoredId.length > 0)) &&
    (receipt.restoredRevision === undefined || (receipt.action === "update" && Array.isArray(receipt.previousBotIds) &&
      Number.isSafeInteger(receipt.restoredRevision) && receipt.restoredRevision > receipt.groupRevision)) &&
    (receipt.outsideEdit === undefined || typeof receipt.outsideEdit === "boolean") &&
    (receipt.ownersBefore === undefined || typeof receipt.ownersBefore === "boolean") &&
    (receipt.previousSourceThreadId === undefined || (receipt.action === "delete" &&
      typeof receipt.previousSourceThreadId === "string" && receipt.previousSourceThreadId.length > 0)) &&
    (receipt.previousBotIds === undefined || (Array.isArray(receipt.previousBotIds) &&
      receipt.previousBotIds.length >= (receipt.action === "update" ? 1 : 2) && receipt.previousBotIds.every((id: unknown) => typeof id === "string" && id.length > 0) &&
      new Set(receipt.previousBotIds).size === receipt.previousBotIds.length)) &&
    receipt?.fingerprintVersion === 1 &&
    typeof receipt?.fingerprint === "string" && /^[a-f0-9]{64}$/.test(receipt.fingerprint) &&
    typeof receipt?.resultId === "string" &&
    Number.isFinite(receipt?.appliedAt));
}

/** The receipt of a request already applied; null when there is none. One that names another card throws. */
export function matchingRequestReceipt(receipts: readonly RoutineRequestReceipt[], request: RoutineRequestCommit): RoutineRequestReceipt | null {
  const receipt = receipts.find((candidate) => candidate.requestId === request.requestId);
  if (!receipt) return null;
  if (
    receipt.action !== request.action ||
    receipt.messageId !== request.messageId ||
    receipt.botId !== request.botId ||
    receipt.threadId !== request.threadId ||
    receipt.fingerprintVersion !== request.fingerprintVersion ||
    receipt.fingerprint !== request.fingerprint
  ) {
    throw new Error("Routine request receipt does not match this confirmation card");
  }
  return receipt;
}

/** Keeps the receipt of a request just applied, newest first; applied before with another result, it throws. */
export function rememberRequest(receipts: RoutineRequestReceipt[], request: RoutineRequestCommit, resultId: string, appliedAt: number): void {
  const existing = matchingRequestReceipt(receipts, request);
  if (existing) {
    if (existing.resultId !== resultId) throw new Error("Routine request receipt has another result");
    return;
  }
  receipts.unshift({ ...request, resultId, appliedAt });
}
