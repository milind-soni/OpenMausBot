// What an unattended routine run's failure turns into: a failure starts the run once more after a short wait, unless a
// second start could only repeat or undo it (a stall the turn watchdog stopped, a stop someone pressed or typed, a
// refusal, a spent cap, a fault of this server or its tool servers that a retry cannot fix); a busy target is waited
// for, a usage limit with a known reset is waited out, and what only the owner can fix fails at once and is told to them
// once per bot and cause, then about once a day while runs keep failing on it, until one of that bot's runs gets through.
// A teammate's failed thread takes the same verdict (host/chief-notices.ts).
import type { RuntimeEvent } from "../shared/runtime-events.ts";
import type { ModelSelection } from "../shared/wire.ts";
import type { BackupRefusal } from "./host/limit-takeover.ts";
import type { ServerText } from "../shared/server-text.ts";
import { trialCreditKind } from "../shared/trial-credit.ts";
import { isCountedSkip, type RoutineRetryCause } from "../shared/routines.ts";
import { engineFailureKind } from "./drivers/engine-errors.ts";
import { CODEX_SIGN_IN_EXPIRED, codexSignInRefused } from "./drivers/codex-errors.ts";
import { classifyError } from "./drivers/retry.ts";
import { hostFaultOf, retryCannotFix } from "./host-fault.ts";
import { outOfProcesses } from "./process-shortage.ts";
import { nextOccurrence } from "./routine-schedules.ts";
import type { Routine, RoutineRun } from "./routines.ts";
import { codedLine, fittedLine, type RoutineLine, type RoutineLineKey } from "./routine-lines.ts";
import { hostTimeZone } from "./turn-clock.ts";
import { classifyContinuable } from "./turn-continuation.ts";

export type RoutineOwnerCause = "signed_out" | "credits" | "usage_limit" | "setup";

/** What is known about a failure besides its words: a cause the server words itself, and the engine's own flags. */
export interface RoutineFailureFacts {
  /** stalled: the turn watchdog stopped it; cap: a spend or turn cap (or the repeat guard) ended it; refused: the server
   * would not start it, or its start failed before the turn began (judged by its words, never retried as a crash). */
  cause?: "stalled" | "busy" | "cap" | "refused";
  stopReason?: string | null;
  setup?: boolean;
  stalled?: boolean;
  trialCredit?: string;
  limitResetsAt?: number;
  /** A usage limit refused it (the runtime error's `limit`). */
  limit?: "engine" | "model" | "credits";
  /** Sibling model IDs sharing the refused allowance, when the engine reported them. */
  limitModels?: string[];
  /** A backup engine takes over from one whose usage limit refused the run, or that is signed out. */
  backupReady?: boolean;
  backupAttempt?: { failed: ModelSelection; target: ModelSelection; scope: BackupRefusal["scope"]; driverKind?: string; payPerUse?: true; models?: string[] };
  refusals?: BackupRefusal[];
  /** The next run a recurring routine's schedule starts, for a run that schedule started, and one interval of that schedule. */
  nextScheduled?: { at: number; interval: number };
  text?: ServerText;
  /** The turn stopped on a tool error (the runtime error's `partial`); a failed run with output reads partly done. */
  partial?: boolean;
  /** Every call that failed was refused by the turn's own gate (a safety-floor block, or the person's no on a card),
   * and the reply was sent beside it: such a run completes, partly done, with the failed step kept in its error line. */
  refusedAfterReply?: boolean;
  /** The bot whose turn failed, when a run has several, and its name for the words about it. */
  botId?: string;
  botName?: string;
  /** A room run only its owner can let through (room-run-failures.ts). */
  awaitsOwner?: boolean;
}

/** On a failed run that only the owner's AI account could have let through: it spent nothing, so it does not count
 * towards spacing its routine out. */
export interface RoutineOwnerMark { ownerCause?: RoutineOwnerCause }

export type RoutineFailureClass =
  | { kind: "retry"; cause: Exclude<RoutineRetryCause, "usage_limit"> }
  | { kind: "busy" }
  | { kind: "owner"; cause: RoutineOwnerCause; resetsAt?: number }
  | { kind: "final" };

/** Why a run that ended well fails instead, when more than its words: `partial: false` reads "didn't finish" whatever the
 * bot said; `lendingRefused` marks a run only the owner can fix (server/host/refused-lending.ts). */
export interface RefusedRunLine { text: string; partial?: false; lendingRefused?: true; status?: RoutineRun["businessResult"] }

/** A failure notification's own words; null stays quiet because the owner was already told. A `reminder` of a cause already
 * told goes to the owner alone: telling the Chief would start a paid turn every day. */
/** `switchedOff`: the failure switched the routine off, which its owner hears of even for a routine that reports in the brief. */
export interface RoutineAlert { detail: string; reminder?: true; switchedOff?: true }

/** `failures` counts the runs that failed on the cause since `at`; the first one from about `remindAt` on tells the owner again.
 * `routineBotId`: whose routine it was told for, when that is another bot: its notification setting and its owner decided
 * whether anyone heard, so the refused bot's own routines still tell theirs. */
export interface RoutineOwnerNotice { botId: string; routineBotId?: string; cause: RoutineOwnerCause; at: number; failures: number; remindAt: number }

export type RoutineRecovery = { queued: true; alert?: RoutineAlert } | { queued: false; error: string; alert?: RoutineAlert | null };

export const ROUTINE_RETRY_MS = 15_000;
const RATE_LIMIT_RETRY_MS = 60_000;
export const ROUTINE_BUSY_RECHECK_MS = 30_000;
export const ROUTINE_BUSY_WAIT_MS = 60 * 60_000;
/** Past this, a usage limit fails the run instead: the routine's next scheduled runs come sooner. */
const LIMIT_WAIT_MS = 12 * 60 * 60_000;
const AFTER_RESET_MS = 60_000;
const DAY_MS = 24 * 60 * 60_000, WEEK_MS = 7 * DAY_MS;
/** A daily run a little early (its start spread, a clock change) still brings that day's reminder. */
const REMIND_EARLY_MS = 2 * 60 * 60_000;
/** startTurn's codes for a bot or thread that is busy for now. */
const BUSY_CODES = new Set(["thread_busy", "thread_limit", "workspace_busy", "settling"]);
/** Stop reasons of a turn someone ended on purpose (Stop, a typed "stop", a settings change that cut it short), the AI
 * declined, a tool call the person denied or that failed after its corrective rounds, or an encrypted-content rejection:
 * none of these should auto-retry. */
const NOT_RETRIED_STOPS = new Set(["cancelled", "interrupted", "refusal", "tool_error", "invalid_encrypted_content"]);
/** What the provider answered for a reason a second start would meet again. */
const REFUSED_KINDS = new Set(["refused", "tool_schema", "tool_count", "image_content"]);
const OWNER_CAUSES = new Set<RoutineOwnerCause>(["signed_out", "credits", "usage_limit", "setup"]);
const STREAM_IDLE_TIMEOUT = "Streaming idle timeout elapsed";

const OWNER_ACTION: Record<Exclude<RoutineOwnerCause, "setup">, (bot?: string) => string> = {
  signed_out: (bot) => `${bot ?? "This bot"}'s AI is signed out. Sign in again in Settings → AI.`,
  credits: (bot) => `${bot ?? "This bot"}'s AI account is out of credit. Add credit with the provider, or choose another AI for ${bot ?? "this bot"}.`,
  usage_limit: (bot) => `${bot ?? "This bot"}'s AI reached its usage limit. Its routines work again once it resets, or choose another AI for ${bot ?? "this bot"} now.`,
};
const TRIAL_ACTION = "The trial Claude credit can't run this. Sign in with your own Claude or ChatGPT account, or add an API key.";
const RETRY_WHY: Record<Exclude<RoutineRetryCause, "usage_limit" | "restarted">, RoutineLineKey> = {
  stalled: "routines.server.part.stalled", rate_limited: "routines.server.part.rateLimited", provider: "routines.server.part.provider",
  failed: "routines.server.part.failed",
};
const FIRST_START: Record<RoutineRetryCause, string> = {
  stalled: "stopped when its AI stalled", restarted: "was cut off when OpenMausBot restarted", rate_limited: "was stopped by a rate limit",
  provider: "failed on a temporary AI error", usage_limit: "was refused by the AI's usage limit", failed: "failed",
};

/** Any failure gets one automatic retry, except a stall the turn watchdog stopped (its Chief hears instead), a
 * stop someone pressed or typed, a refusal, a spent cap, and a fault a second start would meet again (no process could
 * start, a full disk, a tool server that is down). Routine runs and teammate threads both judge by this. */
export function classifyRoutineFailure(failure: string, facts: RoutineFailureFacts = {}): RoutineFailureClass {
  // The server had no room to start the run's engine: the run waits and starts again, as for a busy bot.
  if (facts.cause === "busy" || outOfProcesses(failure)) return { kind: "busy" };
  if (facts.cause === "stalled" || facts.cause === "cap") return { kind: "final" };
  if (facts.stopReason && NOT_RETRIED_STOPS.has(facts.stopReason)) return { kind: "final" };
  if (classifyContinuable(facts.stopReason, failure) === "cap") return { kind: "final" };
  const fault = hostFaultOf(failure, facts.stopReason);
  if (fault && fault !== "signed_out" && retryCannotFix(fault)) return { kind: "final" };
  if (facts.stalled) return { kind: "retry", cause: "stalled" };
  const engine = engineFailureKind(failure);
  const { reason, transient } = classifyError({ text: failure });
  if (facts.trialCredit || (engine === "credits" && !facts.limit)) return { kind: "owner", cause: "credits" };
  if (facts.limit || facts.limitResetsAt || facts.stopReason === "quota" || engine === "usage_limit") {
    return { kind: "owner", cause: "usage_limit", ...(facts.limitResetsAt ? { resetsAt: facts.limitResetsAt } : {}) };
  }
  // Only the engine's own sign-in words or stop reason: a 401, 403 or "forbidden" elsewhere (a region block, a tool, a broker) is no sign-out.
  if (fault === "signed_out" || codexSignInRefused({ message: failure }) || failure.includes(CODEX_SIGN_IN_EXPIRED)) return { kind: "owner", cause: "signed_out" };
  if (reason === "quota") return { kind: "owner", cause: "credits" };
  if (facts.setup || facts.stopReason === "update_required" || facts.stopReason === "setup_required") return { kind: "owner", cause: "setup" };
  if (engine === "rate_limit" || reason === "rate_limited") return { kind: "retry", cause: "rate_limited" };
  if (engine === "overloaded" || engine === "server" || transient) return { kind: "retry", cause: "provider" };
  // A failure nothing above names (a crash, an exit before the result): one more start. A refused start or a named refusal never.
  return reason === "unknown" && facts.cause !== "refused" && !(engine && REFUSED_KINDS.has(engine)) ? { kind: "retry", cause: "failed" } : { kind: "final" };
}

/** Why startTurn would not start a run: busy for now, the workspace spend cap, or any other refusal. A start that threw
 * without a status or code (an engine that would not spawn) is a failure like any other. */
export function dispatchRefusal(error: unknown): RoutineFailureFacts {
  const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown };
  if (typeof code === "string" && BUSY_CODES.has(code)) return { cause: "busy" };
  if (code === "spend_cap") return { cause: "cap" };
  return typeof code === "string" || (typeof status === "number" && status >= 400 && status < 500) ? { cause: "refused" } : {};
}

/** Whether OpenMausBot runs a failed teammate thread once more by itself before its Chief hears of it. */
export function retriesTeammateThread(failure: string, facts: RoutineFailureFacts = {}): boolean {
  return classifyRoutineFailure(failure, facts).kind === "retry";
}

export function engineFacts({ setup, stalled, trialCredit, limitResetsAt, limit, limitModels, partial, refusedAfterReply, text }: RuntimeEvent & { type: "runtime.error" }): RoutineFailureFacts {
  return { setup, stalled, trialCredit, limitResetsAt, limit, ...(limitModels?.length ? { limitModels: [...limitModels] } : {}), partial, refusedAfterReply, text };
}

/** Host-local, with its zone: on a Cloud home the host's zone need not be the reader's. */
function when(at: number): string {
  return whenParams(at).resets;
}

export function whenParams(at: number): { resets: string; resetsAt?: number; timeZone?: string } {
  const timeZone = hostTimeZone();
  try {
    return { resets: `${new Date(at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone })} (${timeZone})`, resetsAt: at, timeZone };
  } catch {
    return { resets: `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC` };
  }
}

function attend(run: RoutineRun, line: RoutineLine): void {
  Object.assign(run, line.codes, { attention: line.text });
}

export function roomGoalAwaitsPerson(run: Pick<RoutineRun, "target" | "goalStatus">): boolean {
  return run.target === "room-goal" && (run.goalStatus === "needs-input" || run.goalStatus === "paused");
}

const MAX_BACKUP_RETRIES = 4;

/** Queues a retry on a backup AI: once when only a boolean readiness is known, or across up to MAX_BACKUP_RETRIES
 * distinct untried backup targets while the run has produced no output yet. */
function requeueBackup(run: RoutineRun, cause: "usage_limit" | "failed", failure: string, now: number, facts: RoutineFailureFacts): boolean {
  if (run.target !== "bot") return false;
  const { backupAttempt: attempt, refusals } = facts;
  const same = (a: ModelSelection, b: ModelSelection) => a.instanceId === b.instanceId && a.model === b.model;
  const matches = (refusal: BackupRefusal, pick: ModelSelection) => same(refusal.selection, pick)
    || (refusal.selection.instanceId === pick.instanceId && refusal.models?.includes(pick.model) === true);
  const entry: BackupRefusal | undefined = attempt ? {
    selection: attempt.failed, scope: attempt.scope,
    ...(attempt.driverKind ? { driverKind: attempt.driverKind } : {}),
    ...(attempt.payPerUse ? { payPerUse: true as const } : {}),
    ...(attempt.models?.length ? { models: [...attempt.models] } : {}),
  } : undefined;
  if (attempt && (same(attempt.failed, attempt.target)
    || (attempt.failed.instanceId === attempt.target.instanceId && attempt.models?.includes(attempt.target.model) === true)
    || refusals?.some((refusal) => matches(refusal, attempt.failed) || matches(refusal, attempt.target)))) return false;
  if (run.retried === undefined) {
    const queued = requeueOnce(run, cause, failure, now, now + ROUTINE_RETRY_MS);
    if (queued && entry) refusals?.push(entry);
    return queued;
  }
  if (!entry || !refusals?.length || refusals.length >= MAX_BACKUP_RETRIES || run.output) return false;
  refusals.push(entry);
  run.status = "queued";
  run.retried = cause;
  run.retryAt = now + ROUTINE_RETRY_MS;
  delete run.error;
  return true;
}

/** Queues the run's one second start; false when it already had it or is not a bot's run. */
export function requeueOnce(run: RoutineRun, cause: RoutineRetryCause, failure: string, now: number,
  at = now + (cause === "rate_limited" ? RATE_LIMIT_RETRY_MS : ROUTINE_RETRY_MS)): boolean {
  if (run.target !== "bot" || run.retried !== undefined) return false;
  run.status = "queued";
  run.retried = cause;
  run.retryAt = at;
  attend(run, cause === "usage_limit" ? codedLine("attention", "routines.server.limitWait", whenParams(at))
    : cause === "restarted" ? codedLine("attention", "routines.server.retryAfterRestart")
      : failure === STREAM_IDLE_TIMEOUT ? codedLine("attention", "routines.server.retryAfterStreamIdle")
      : codedLine("attention", "routines.server.retryAfter", { why: RETRY_WHY[cause], failure }));
  delete run.error;
  return true;
}

/** The second start's own line, so a run that already did part of its work does not do it twice. */
export function retryNote(cause: RoutineRetryCause): string {
  return `[OpenMausBot: this run's first start ${FIRST_START[cause]} before it finished. If it already did part of the work, ` +
    "check what it did (files, messages sent, anything started) so nothing is done twice; then finish the routine.]";
}

/** The second start's whole message when the first start's is already in the conversation: the routine's instructions,
 * attachments and previous-run excerpt are read from there and not sent, and paid for, a second time. */
export function continueNote(cause: RoutineRetryCause): string {
  return `[OpenMausBot: this run's first start ${FIRST_START[cause]} before it finished. The routine's instructions are in the message above ` +
    "and are not repeated here. Check what the first start already did (files, messages sent, anything started) so nothing is done twice; then finish the routine.]";
}

/** Whether the conversation a second start continues still holds the first start's message (`prompt`) for its engine:
 * a session it resumes does, and a replayed one only while that message and all after it fit the replay's budget. */
export function sessionHolds(input: { resumes: boolean; messages: ReadonlyArray<{ role: string; text?: string }>; prompt: string; budgetBytes: number; maxMessages?: number }): boolean {
  const at = input.messages.findLastIndex((message) => message.role === "user" && message.text === input.prompt);
  if (at < 0) return false;
  if (input.resumes) return true;
  const replayed = input.messages.slice(at);
  return replayed.length <= (input.maxMessages ?? 40) && replayed.reduce((bytes, message) => bytes + Buffer.byteLength(message.text ?? ""), 0) <= input.budgetBytes;
}

/** A second start whose engine session will not hold the first start's message: one moved to a backup AI or waiting out a
 * usage limit, or a routine that calls a /command, which is only expanded where it is sent. */
const startsAfresh = (run: Pick<RoutineRun, "retried" | "attentionCode">, prompt: string): boolean =>
  run.retried === "usage_limit" || run.attentionCode === "routines.server.backupSignedOut" || run.attentionCode === "routines.server.backupAi"
  || /(?:^|\s)\/[A-Za-z][\w:-]*/.test(prompt);

/** What a run's start sends: `first`, what its first start sent, alone; for the one second start, the short note when the
 * engine resumes a session that already holds `first` (`said`), else `first` again with the note. */
export function startPrompt(run: Pick<RoutineRun, "retried" | "attentionCode">, prompt: string, first: string, said: (first: string) => boolean): string {
  if (!run.retried) return first;
  return !startsAfresh(run, prompt) && said(first) ? continueNote(run.retried) : `${first}\n\n${retryNote(run.retried)}`;
}

type NoticeKey = Pick<RoutineOwnerNotice, "botId" | "routineBotId" | "cause">;

const noticeOf = (notices: RoutineOwnerNotice[], key: NoticeKey) =>
  notices.find((notice) => notice.botId === key.botId && notice.routineBotId === key.routineBotId && notice.cause === key.cause);

function firstNotice(notices: RoutineOwnerNotice[], key: NoticeKey, at: number): boolean {
  if (noticeOf(notices, key)) return false;
  notices.push({ ...key, at, failures: 0, remindAt: at + DAY_MS });
  return true;
}

function ownerAlert(notices: RoutineOwnerNotice[], key: NoticeKey, action: string, now: number, botName = "This bot"): RoutineAlert | null {
  const first = firstNotice(notices, key, now);
  const notice = noticeOf(notices, key)!;
  notice.failures += 1;
  if (first) return { detail: action };
  if (now < notice.remindAt - REMIND_EARLY_MS) return null;
  notice.remindAt = Math.max(notice.remindAt, now) + DAY_MS;
  const since = new Date(notice.at).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  return { detail: `${botName} could not run ${notice.failures} ${notice.failures === 1 ? "time" : "times"} since ${since}. ${action}`, reminder: true };
}

/** What a failed attempt becomes. A queued run is changed in place; a failing one is the caller's to fail with `error`. */
export function recoverRun(run: RoutineRun, failure: string, facts: RoutineFailureFacts, now: number, notices: RoutineOwnerNotice[]): RoutineRecovery {
  const judged = classifyRoutineFailure(failure, facts), botId = facts.botId ?? run.botId, { botName } = facts;
  // A room's run never starts again by itself: its message is already posted there.
  const verdict: RoutineFailureClass = run.target === "bot" || facts.awaitsOwner ? judged : { kind: "final" };
  const again = run.retried
    ? failure === STREAM_IDLE_TIMEOUT
      ? codedLine("error", "routines.server.failedAfterStreamIdleRetry")
      : codedLine("error", "routines.server.failedAfterRetry", { failure })
    : fittedLine("error", failure, facts.text, run.botId);
  const failed = (line: RoutineLine, alert?: RoutineAlert | null): RoutineRecovery => {
    Object.assign(run, line.codes);
    return { queued: false, error: line.text, ...(alert === undefined ? {} : { alert }) };
  };
  if (verdict.kind === "busy") {
    // A server with no room to start the run's engine is waited for once, 30 s, behind the server's own wait for room; a
    // second refusal fails the run with it. Each recheck is a real spawn, unlike a busy bot's, so a server that stays full
    // is not asked for a process every 30 s for an hour, and the routine's failure spacing counts the run at once.
    const noRoom = outOfProcesses(failure);
    if (noRoom && run.roomWaited) return failed(again);
    if (noRoom) run.roomWaited = true;
    run.deferredAt ??= now;
    // A run of checked items waits as long as its bot is busy with the person, which is not a failure; a server with no room
    // to start it is held to the same hour as any other run.
    if (now - run.deferredAt >= ROUTINE_BUSY_WAIT_MS && (run.checkKey === undefined || noRoom)) return failed(codedLine("error", "routines.server.stillBusy", { minutes: ROUTINE_BUSY_WAIT_MS / 60_000, failure }));
    run.status = "queued";
    run.retryAt = now + ROUTINE_BUSY_RECHECK_MS;
    attend(run, codedLine("attention", "routines.server.waitingToStart", { failure }));
    delete run.error;
    return { queued: true };
  }
  if (verdict.kind === "retry") return requeueOnce(run, verdict.cause, failure, now) ? { queued: true } : failed(again);
  if (verdict.kind === "final") return failed(again);
  if (verdict.cause === "usage_limit" && facts.backupReady && requeueBackup(run, "usage_limit", failure, now, facts)) {
    attend(run, codedLine("attention", "routines.server.backupAi"));
    return { queued: true };
  }
  // A signed-out AI's run starts again on the backup the person chose; its start there says once that it needs signing in.
  if (verdict.cause === "signed_out" && facts.backupReady && requeueBackup(run, "failed", failure, now, facts)) {
    attend(run, codedLine("attention", "routines.server.backupSignedOut"));
    return { queued: true };
  }
  const reset = verdict.resetsAt, notice: NoticeKey = { botId, ...(botId === run.botId ? {} : { routineBotId: run.botId }), cause: verdict.cause };
  // A recurring routine's next scheduled run, due within one interval after the reset, does the same work: no start at the reset.
  const nextCovers = reset !== undefined && facts.nextScheduled !== undefined && facts.nextScheduled.at <= reset + facts.nextScheduled.interval;
  if (reset && !nextCovers && reset > now && reset - now <= LIMIT_WAIT_MS && requeueOnce(run, "usage_limit", failure, now, reset + AFTER_RESET_MS)) {
    return { queued: true, ...(firstNotice(notices, notice, now) ? { alert: { detail: `This bot's AI reached its usage limit. This run starts again at ${when(reset + AFTER_RESET_MS)}.` } } : {}) };
  }
  run.ownerCause = verdict.cause;
  // A plan's refusal says its own renewal date and way on.
  const said = verdict.cause === "credits" && facts.trialCredit && trialCreditKind(failure) ? TRIAL_ACTION : failure;
  const action = verdict.cause !== "setup" && !(verdict.cause === "credits" && facts.trialCredit) ? OWNER_ACTION[verdict.cause](botName)
    : botName ? `${botName}: ${said}` : said;
  const alert = run.deliver === "brief" ? null : ownerAlert(notices, notice, action, now, botName);
  if (botName && botId !== run.botId) return failed(fittedLine("error", action.includes(failure) ? action : `${action} The AI said: “${failure}”`, undefined, run.botId), alert);
  return failed(verdict.cause === "signed_out" ? codedLine("error", "routines.server.signedOut", { failure }) : fittedLine("error", failure, verdict.cause === "setup" ? undefined : facts.text, run.botId), alert);
}

export function loadOwnerNotices(value: unknown): RoutineOwnerNotice[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((notice) => typeof notice?.botId === "string" && OWNER_CAUSES.has(notice.cause)
    && [notice.at, notice.failures, notice.remindAt].every(Number.isFinite)
    ? [{ botId: notice.botId, ...(typeof notice.routineBotId === "string" ? { routineBotId: notice.routineBotId } : {}), cause: notice.cause as RoutineOwnerCause, at: notice.at as number, failures: notice.failures as number, remindAt: notice.remindAt as number }] : []).slice(-500);
}

export function weekRuns(runs: readonly RoutineRun[], routineId: string, now: number): { ok: number; total: number } | undefined {
  let ok = 0, total = 0;
  for (const run of runs) {
    if (run.routineId !== routineId || !["completed", "failed", "missed"].includes(run.status) || isCountedSkip(run) || (run.finishedAt ?? run.createdAt) < now - WEEK_MS) continue;
    total += 1;
    if (run.status === "completed") ok += 1;
  }
  return total ? { ok, total } : undefined;
}

/** A scheduled run's next scheduled occurrence and one interval of its schedule; none for a run started by hand, at startup or
 * by an event, or for a one-time or limit-reset routine. */
export function nextScheduledRun(run: RoutineRun, routines: readonly Routine[]): RoutineFailureFacts["nextScheduled"] {
  if ((run.triggerSource ?? (run.manual ? "manual" : "schedule")) !== "schedule") return undefined;
  const routine = routines.find((candidate) => candidate.id === run.routineId);
  if (!routine?.enabled || routine.nextRunAt == null) return undefined;
  const { schedule, nextRunAt: at } = routine;
  const following = schedule.type === "cron" ? nextOccurrence(schedule, at) : null;
  const interval = schedule.type === "interval" ? schedule.everyMinutes * 60_000 : schedule.type === "daily" ? DAY_MS
    : following !== null ? following - at : null;
  return interval === null ? undefined : { at, interval };
}
