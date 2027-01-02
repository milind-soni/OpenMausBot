import { enqueueAutomationEvent, eventReady, startEvent, dueTimeouts, consumeCheckpoint, validateEventRun, type EventOrigin, type EventRunFields } from "./routine-events.ts";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { DATA_DIR } from "./config.ts";
import type { RuntimeEvent } from "./contracts.ts";
import { AutomationFile } from "./automation-storage.ts"; import { beginSaves, endSaves, saveSoon } from "./save-batch.ts"; import { RunProgressSave } from "./routine-progress-save.ts";
import { redactSecretsInText } from "./redact.ts";
import { activeRunsOf, schedulableRuns, dueHoldOf, nextDueOf, schedulerDueOf, wakeHoldOf } from "./routine-due.ts";
import { startDueTimer, type DueTimer } from "./due-timer.ts";
import type { GroupGoalRunStatus } from "../shared/group-goal-run.ts";
import type { ModelSelection } from "../shared/wire.ts";
import type { BackupRefusal } from "./host/limit-takeover.ts";
import { intervalAllowsOccurrence, isSameLocalDay, latestIntervalOccurrence } from "./routine-intervals.ts";
import { initialOccurrence, limitResetOccurrence, mergeScheduleUpdate, nextOccurrence, rescheduledLocalTimes, RoutineScheduleError, type RoutineSchedule, type RoutineScheduleInput } from "./routine-schedules.ts"; import { markRunsHandled, noteAlertOnce } from "./routine-alert-once.ts";
import { runsOnce } from "../shared/limit-reset.ts"; import { limitResetRunOwed } from "./limit-reset-owed.ts";
import {
  isRoutineProblemRun, type RoutineAccess, type RoutineCheck, type RoutineCheckAccounts, type RoutineScript, type RoutineScriptRun, type RoutineContextAttachment, type RoutineDelivery, type RoutineIntervalWindow, type RoutineRetryCause,
  type RoutineComputer, type RoutineFailurePause, type RoutineHoldCause, type RoutineRunReport, type RoutineRunStatus, type RoutineRunTrigger, type RoutineScriptJson, type RoutineSignedOutApp,
} from "../shared/routines.ts";
import type { PartPair, RoutinePart } from "./package-parts.ts";
import {
  composeExecutionPrompt, continuityCarry, ROUTINE_DEFERRAL_NOTICE_MS, ROUTINE_SUPERSEDED,
  routineFailure, supersededBy,
} from "./routine-execution.ts";
import { RoomRunFailures, type RoomRunBots } from "./room-run-failures.ts";
import {
  dispatchRefusal, engineFacts, nextScheduledRun, recoverRun, requeueOnce, roomGoalAwaitsPerson, startPrompt, type RefusedRunLine, type RoutineAlert, type RoutineFailureFacts, type RoutineOwnerMark, type RoutineOwnerNotice,
} from "./routine-recovery.ts";
import { beginWait, holdingRuns, openAsk, openWork, settleAsk, UNANSWERED, endedWaits, unansweredRuns, waitingFor, waitsOnOpenWork, type RoutineRunAsk } from "./routine-waits.ts";
import { failsLikeLastOutcome, outcomesNewestFirst } from "./routine-outcomes.ts"; import { createRunGate, type RunPreparation } from "./routine-run-gate.ts";
import { busyWait, markStop, RunClock, runOverLimit, SlowStops, withBoundedStops, type StopState } from "./routine-bounds.ts"; import { type RoutineFile, keepUnreadableAside, readRoutineFile, UNREADABLE_RETRY_MS } from "./routine-file.ts";
import { noStartAlert, turnBackOn } from "./routine-no-start.ts"; import { afterRunSpacing, failureSpacingAlert, runSpacing } from "./routine-failure-spacing.ts"; import { checkFoundNothing, clearFailureStreak, pauseForFailures, pauseRestartedFailures, restoreRejectedStreak, type ClearedFailureStreaks } from "./routine-failure-pause.ts"; import { blockingRun, recordSkip, type RoutineSkips } from "./routine-skips.ts";
import { restartRetryAt, startupDecision } from "./routine-restarts.ts"; import { routineHealthOf, type RoutineHealth } from "./routine-health.ts"; import { Occurrences, ROUTINE_TURN_GONE } from "./routine-occurrences.ts"; import type { Occurrence } from "./routine-ledger.ts";
import { planOccurrence, runsDueOccurrence, settleRestored, skipsLateScript, staggered, willCatchUp } from "./routine-catch-up.ts"; import { evictRuns } from "./routine-run-history.ts"; import { RunWatch } from "./routine-run-watch.ts"; import { scheduleSection, type ScheduleSection } from "./routine-schedule-report.ts";
import { eventReceipt, EVENT_RETRY_WINDOW_MS, MAX_EVENT_RECEIPTS, type EventRunReceipt } from "./routine-event-receipts.ts"; import { waitsToWakeAgain, wakeGiveUp, wakeRetry, wakeRetryEnded, type WakeRetryMark } from "./routine-wake-retry.ts";
import { clearSignedOut, markSignedOut, needsOtherApps, readingAs, replaceAccount, type SignedOutApp } from "./routine-apps.ts"; import { attachmentPathsOf } from "./routine-attachments.ts"; import { cloneRoutine, cloneRun, heldRun, routinesWithHealth, routineWithHealth, runHeldById, runsNewestFirst } from "./routine-list.ts";
import { loadInstalledPackage, matchingRequestReceipt, rememberRequest } from "./routine-load.ts";
import { applyHolds, holdCauses, type AppliedHolds } from "./routine-holds.ts"; import { BARRED_WHILE_RUNNING, barredRoutines, endRuns, switchOff, type EndedRuns } from "./routine-barred.ts"; import { dueFrom, postponedRoutines, waitsForResume } from "./routine-postponed.ts";
import { cancelUnfinishedRuns, interruptRunTurns } from "./routine-stops.ts"; import { refuseKeptComputer } from "./routine-computer.ts";
import { sanitizeInput, turnOnOneConversation } from "./routine-input.ts"; import { dropRoutineBot, earliestLanePlan, occurrenceRoutineId, freeLaneBots, lanesPaused, laneBusy, occurrenceRow, onLane, routineBots, updatedRoutineBots } from "./routine-lanes.ts"; import { BehindBusy } from "./routine-behind-busy.ts";
import { applyCheckResult, codedLine, keptRunOutput, nothingNewLine, routineLine, runLineFields, type RoutineLine, type RoutineLineCodes, type RoutineTroubleCode } from "./routine-lines.ts";
import { checkHold, CHECK_BOOT_HOLD_MS, codeFirst, recordCheckRun, type CheckHold } from "./routine-check-pacing.ts";
import type { RoutineScriptInput } from "./routine-script.ts";
import type { RoutineCheckResult, RoutineChecks } from "./routine-check-types.ts";
import { lastTick, scriptLostRun, scriptIdentity, scriptRanFor, scriptResultKept } from "./routine-script-runs.ts"; import { assertArgsRun, clearScriptArgs, heldArgsRoutines, holdArgsRun, spentScriptArgs, startScriptArgs, type ScriptArgsFields } from "./routine-run-args.ts";
import { reachableRoutineReceipts, type RoutineRequestCommit, type RoutineRequestCommitFor, type RoutineRequestOwner, type RoutineRequestReceipt } from "./routine-request-receipt.ts";
import { allocateRun, applyResultsInput, clearQueuedLent, resolveRoutineResultsThread, routineRunDefinition, type ResultsThreadAllocation } from "./routine-run-definition.ts";

export type { RoutineContextAttachment, RoutineIntervalWindow, RoutineRunStatus, RoutineRunTrigger };
export { intervalHasRestrictions } from "./routine-intervals.ts";
export { nextOccurrence, RoutineScheduleError } from "./routine-schedules.ts";
export type { RoutineIntervalSchedule, RoutineIntervalScheduleInput, RoutineSchedule, RoutineScheduleInput } from "./routine-schedules.ts";

/** `cloud` runs the agent inside the bot's Boat VM; `maus` runs the bot's own provider and borrows only its computer tools. */
export type RoutineRunOn = "maus" | "cloud";
export type RoutineTarget = "bot" | "room-goal" | "room-message";
export type RoutineGoalStatus = Exclude<GroupGoalRunStatus, "working">;
export interface Routine extends RoutineTroubleCode {
  id: string;
  name: string;
  prompt: string;
  target: RoutineTarget;
  botId: string; /** Every bot it runs for, `botId` first, when more than one (routine-lanes.ts). */ botIds?: string[];
  groupId?: string; /** A room message's picks from the @ list, so a name several bots share reaches the one meant (shared/room-mentions.ts). */ mentions?: string[];
  runOn: RoutineRunOn; /** May use the person's lent computer on their own server; off unless they saved it on. */ useLentComputer?: true;
  enabled: boolean;
  schedule: RoutineSchedule;
  durationMinutes: number;
  timeoutMinutes?: number; maxAiRunsPerDay?: number; /** The most AI runs its checks may start in any 24 hours; absent takes CHECK_RUNS_PER_DAY (routine-check-pacing.ts). */ checkRunTimes?: number[];
  attachments?: RoutineContextAttachment[];
  continuity?: boolean; sameConversation?: boolean;
  modelSelection?: ModelSelection;
  overlap?: "skip" | "queue";
  runOnStartup?: boolean; pushLine?: string; misfire?: "skip" | "catch_up"; catchUpMaxMinutes?: number; pauseAfterFiring?: true; pausedAfterFiringAt?: number;
  checks?: RoutineCheck[]; accounts?: RoutineCheckAccounts; access?: RoutineAccess; deliver?: RoutineDelivery;
  /** Runs on each tick in place of checks (routine-script.ts). */
  script?: RoutineScript;
  /** What its script did last, and keeps for its next run. */
  scriptRun?: RoutineScriptRun;
  checkedAt?: number; quietAt?: number;
  checkTrouble?: string; signedOut?: RoutineSignedOutApp[];
  wakeAt?: number;
  skippedRuns?: number;
  lastSkippedAt?: number;
  failureStreak?: number;
  /** Its newest runs in a row whose cloud computer did not start, while its scheduled runs are spaced out for it. */
  noStartStreak?: number;
  weekRuns?: { ok: number; total: number };
  warning?: string; resetWarning?: string;
  heldFor?: RoutineHoldCause; pausedForFailures?: RoutineFailurePause; failedInRow?: { runs: number; at: number };
  sourceThreadId?: string; computer?: RoutineComputer;
  resultsThreadId?: string;
  lastReportedThreadId?: string;
  installedPackage?: RoutinePackageStamp;
  nextRunAt: number | null;
  createdAt: number; /** When a person or a bot last changed it: the scheduler moves only `updatedAt`. */ editedAt?: number;
  updatedAt: number; /** A chat changed its script, and nobody saved the routine in the calendar since. */ scriptFromChat?: true;
}

export interface RoutinePackageStamp {
  installId: string;
  key: string;
  parts: Record<RoutinePart, PartPair>;
}

export interface RoutineRun extends RoutineLineCodes, RoutineOwnerMark, WakeRetryMark, EventRunFields, ScriptArgsFields {
  scriptResult?: RoutineScriptRun["result"]; businessResult?: RoutineScriptRun["result"] | "failed";
  id: string;
  routineId: string;
  routineRevision?: number;
  routineName: string;
  prompt?: string;
  durationMinutes?: number;
  timeoutMinutes?: number;
  attachments?: RoutineContextAttachment[];
  target: RoutineTarget;
  goalStatus?: RoutineGoalStatus;
  groupId?: string;
  botId: string; /** Its lane's occurrence id when its routine ran for several bots (routine-lanes.ts); kept when the bots change. */ laneId?: string;
  runOn: RoutineRunOn; /** The routine's opt-in as it stood when the run started; absent means it lends nothing. */ useLentComputer?: true;
  scheduledFor: number;
  status: RoutineRunStatus;
  manual: boolean;
  deferredAt?: number;
  /** Set when the run waited once because the server had no room to start its engine (routine-recovery.ts). */
  roomWaited?: true;
  deferredNoticeAt?: number;
  /** How long a scheduled run has been seen queued behind its bot's other work, added up pass by pass (routine-bounds.ts `busyWait`). */
  busyMs?: number;
  /** On a `missed` row: the occurrences it stands for (routine-skips.ts). */
  skipped?: RoutineSkips;
  /** A queued run starts no earlier than this. */
  retryAt?: number;
  retried?: RoutineRetryCause; backupRefusals?: BackupRefusal[];
  /** When its current wait began; read only while the run is waiting. */
  waitingSince?: number;
  asked?: RoutineRunAsk; resultTurnId?: string;
  /** Time spent waiting on the person's answers, which the run limit does not count. */
  waitedMs?: number;
  /** Time spent in status `running` since its current start, added up pass by pass: what the default run limit counts (routine-bounds.ts). */
  workedMs?: number;
  triggerSource?: RoutineRunTrigger;
  /** "app": a connected-app event started it; "wait": a wait's follow-up did (its triggerSource stays "webhook", an outside event). sameConversation: its trigger keeps one conversation (routine-same-conversation.ts). */
  eventSource?: "app" | "wait"; /** Security invariant: harness-set only, on the follow-up of a wait a person's own turn set (waits.ts setBy): that run is theirs, not an outside event's. */ waitSetBy?: "owner" | "person"; /** Security invariant: harness-set only, on the follow-up of a wait set by a turn that could use the person's lent computer on their own server (waits.ts lends). */ waitLends?: true; /** Harness-set only, on the follow-up of a wait: the SDK tenant it works for (waits.ts tenant). Read with waitTenantOf: no copy of a run has it, so no client is sent one. */ waitTenant?: string; sameConversation?: true; /** A person's own "Run now" test of its webhook started it: a usage cap treats it as a run started by hand. */ byPerson?: true; /** Security invariant: harness-set only, when the webhook that started it carried instructions the person set up (webhooks.ts webhookRunNote), so the work it hands on is theirs too (outside-lineage.ts routineRunOrigin). */ ownInstructions?: true;
  webhookId?: string;
  deliveryId?: string;
  sourceThreadId?: string; computer?: RoutineComputer;
  resultsThreadId?: string;
  threadId?: string;
  startedAt?: number;
  finishedAt?: number;
  output?: string;
  attention?: string;
  error?: string; partial?: boolean; /** It could not use the computer the person lends because its routine isn't confirmed as theirs: said on every run, never spacing it out. */ lendingRefused?: true;
  cost?: number | null;
  denials?: string[];
  report?: RoutineRunReport;
  access?: RoutineAccess;
  deliver?: RoutineDelivery; pushLine?: string;
  checkKey?: string;
  createdAt: number;
  seenAt?: number;
  pauseAfterFiringHandled?: true;
}

export type { RoutineRequestCommit, RoutineRequestOwner, RoutineRequestReceipt } from "./routine-request-receipt.ts";

export interface RoutineInput {
  name: string;
  prompt: string;
  target?: RoutineTarget;
  botId: string; /** Bots it runs for, `botId` always first. Omitted on an update, they stay (a new `botId` alone takes its old bot's place); null, an empty list or a list of `botId` alone clears the others, and a list of another bot alone adds it. */ botIds?: string[] | null;
  groupId?: string | null; /** A room message's picks from the @ list. Null clears them; omission keeps them, unless the words change. */ mentions?: string[] | null;
  runOn?: RoutineRunOn; useLentComputer?: boolean;
  enabled?: boolean;
  schedule: RoutineScheduleInput;
  durationMinutes?: number;
  timeoutMinutes?: number | null; maxAiRunsPerDay?: number | null; /** A higher daily cap for the AI runs its checks start; `null` goes back to the default. */
  attachments?: RoutineContextAttachment[];
  continuity?: boolean; sameConversation?: boolean;
  modelSelection?: ModelSelection | null;
  overlap?: "skip" | "queue"; pauseAfterFiring?: boolean;
  runOnStartup?: boolean; pushLine?: string | null; misfire?: "skip" | "catch_up" | null; catchUpMaxMinutes?: number | null;
  checks?: RoutineCheck[] | null; accounts?: RoutineCheckAccounts | null; access?: RoutineAccess | null; deliver?: RoutineDelivery | null;
  script?: RoutineScriptInput | null;
  resultsThreadId?: string | null; computer?: RoutineComputer | null;
}

export type { RoutineCheckResult, RoutineChecks } from "./routine-check-types.ts";

export interface RoutineManagerOptions {
  file?: string;
  now?: () => number;
  /** Every payload must be `{ kind, … }`: the server numbers and replays frames by it. */
  emit?: (payload: Record<string, unknown>) => void;
  botState: (botId: string) => "ready" | "busy" | "missing"; /** The messages of an app's customers waiting for a place at the bot (platform/waiting.ts). */ messages?: { goesBefore(botId: string, waitedMs: number): boolean; runStarted(botId: string): void }; /** Whether the bot is here to take a run (botState is not "missing"), without counting its busy threads. */ botPresent?: (botId: string) => boolean; /** The bot works on its team's computer, which every one of its turns uses. */ teamComputer?: (botId: string) => boolean;
  /** Whether this routine's author may no longer use its bot (a team's, taken from them): it is switched off instead of run. */ barred?: (routineId: string) => boolean; /** The same for webhooks (webhooks.ts), which keep whose they are themselves. */ endBarredWebhooks?: () => void; /** Whether this routine starts nothing for now: its runs stay due, or queued, and it stays on. */ waits?: (routineId: string) => boolean; /** Why this bot takes no runs now (or not `run`), in the person's words; null when it does. */ pausedText?: (botId: string, run?: RoutineRun) => string | null; /** The person paused this bot: its runs are let go quietly, not failed into To review. */ held?: (botId: string) => boolean; /** A reached usage cap (host/usage-cap-gate.ts): `capSkip` for a scheduled occurrence, which is counted on one `missed` row per cap and period and never switches the routine off; `capText` for a run already queued. */ capSkip?: (botId: string, routineId: string) => { behind: string; resetsAt: number; words(count: number): RoutineLine } | null; capText?: (botId: string, trigger: RoutineRunTrigger) => string | null;
  goalState?: (groupId: string | undefined, coordinatorBotId: string, target?: RoutineTarget) => "ready" | "busy" | "missing";
  createTask: (botId: string, title: string, run?: RoutineRun) => { threadId: string } | null;
  joinConversation?: (run: RoutineRun) => string | null;
  createGoalTask?: (groupId: string, title: string) => { threadId: string } | null;
  isResultsThread?: (botId: string, threadId: string) => boolean;
  rememberReportedThread?: boolean;
  rememberEventReport?: (run: RoutineRun, threadId: string) => void;
  resolveResultsThread?: (routine: Routine, forceNew: boolean) => { threadId: string; main?: true; previous?: true } | undefined;
  eventResultsThread?: (event: { webhookId: string; webhookName: string; botId: string; eventSource?: "app" | "wait"; waitSetBy?: "owner" | "person" }) => string | undefined;
  frozenResultsThread?: (botId: string, threadId: string) => boolean;
  discardResultsThread?: (botId: string, threadId: string) => void;
  startTurn: (
    botId: string,
    threadId: string,
    prompt: string,
    runOn: RoutineRunOn,
    triggerSource: RoutineRunTrigger,
    onDispatchError: (message: string) => void, runId: string, refusals?: readonly BackupRefusal[],
  ) => Promise<void>;
  startGoal?: (
    groupId: string | undefined,
    threadId: string,
    prompt: string,
    coordinatorBotId: string,
    runId: string,
    onDispatchError: (message: string) => void,
    target: RoutineTarget, mentions?: string[],
  ) => Promise<void>;
  interruptTurn?: (botId: string, threadId: string) => Promise<void>;
  interruptGoal?: (
    groupId: string | undefined,
    threadId: string,
    outcome?: { status: "stopped" | "limit-reached"; detail: string },
  ) => Promise<void>;
  onRunChanged?: (run: RoutineRun) => void;
  /** The thread's engine session will resume holding this message, so a second start need not send it again. */ promptSaid?: (threadId: string, prompt: string) => boolean;
  onRunFailed?: (run: RoutineRun, alert?: RoutineAlert | null) => void;
  onRunDeferred?: (run: RoutineRun, alert?: RoutineAlert) => void;
  /** A run a restart cut off, before it starts again or fails: its old turn's work must not resume as well. */
  onRunCut?: (run: RoutineRun) => void;
  hasPendingDelegations?: (threadId: string) => boolean; /** A card in this thread is open for the person (connect an app, sign in, a password), so its pending work waits on them. */ waitsOnPerson?: (threadId: string) => boolean; /** What a run a restart cut ends with in place of starting again, or null (memory-freeze-restart.ts). */ restartCut?: (threadId: string, startedAt: number | undefined) => string | null; finalFailure?: (threadId: string, run: RoutineRun, turnId?: string) => string | RefusedRunLine | null;
  /** The turn in this thread is a routine's own, not one a person started there while its run waits on teammates. */
  routineTurn?: (threadId: string) => boolean; /** The thread's latest turn is one a person started there by typing (false when not known, e.g. after a restart). */ personTurn?: (threadId: string) => boolean;
  /** When an engine's usage limit resets (epoch ms), or null while that is not known. */
  limitResetAt?: (engine: string) => number | null; limitResetWarning?: (engine: string) => string | undefined;
  /** The bot has a backup engine to continue on when its own engine's usage limit refuses a run, or it is signed out. */
  limitBackup?: (botId: string, scope: BackupRefusal["scope"], threadId?: string, refusals?: readonly BackupRefusal[], limitModels?: readonly string[]) => boolean | RoutineFailureFacts["backupAttempt"] | null; roomBots?: RoomRunBots;
  /** Work this thread handed to another bot is still open, so its wait is not only on the person. */
  handedOffWorkLive?: (threadId: string) => boolean;
  launchId?: string;
  /** A Cloud home woken from a sleep it was stopped for (server/cloud-power.ts): not a startup, so no "run on startup". */
  skipStartupRuns?: boolean; /** What a run needs before it starts (its cloud computer awake and answering): null when nothing, else resolves null when ready or with why the run cannot start. `preparing` is the run's line meanwhile. Only a run nobody started by hand is held; the signal aborts once the run no longer waits to start. */ prepareRun?: RunPreparation<RoutineRun>; preparing?: string;
  checks?: RoutineChecks;
  /** routines.json, unreadable at start, can be read now. True: the host starts the process afresh instead, so that what
   * settles at start (who owns a Cloud's routines, its holds) sees them before any runs; nothing is loaded here. */
  restartsToReload?: () => boolean;
  /** routines.json became readable again while this process ran, and its routines are loaded. */
  onReadable?: () => void;
  /** This copy is frozen by a move to another home (move-freeze.ts): nothing here is turned back on. */
  moveFrozen?: () => boolean;
  draining?: () => boolean;
  /** The machine this runs on, so a run another machine holds a lease on is told from one this machine left behind; and whether it is a Cloud home, for the words of a missed run. */
  home?: { machine?: string; cloud?: boolean };
  /** Whether the run's conversation has a turn working or about to start; null when that cannot be told. Without it no run is taken for lost. */
  turnLive?: (run: RoutineRun) => boolean | null;
}

const WAKE_HORIZON_MS = 60 * 60_000;

export const ROUTINE_RESTARTED = "OpenMausBot restarted while this routine was running";
const MAX_RUNS = 2_000;
const earliest = (...times: Array<number | null>): number | null => times.reduce<number | null>((first, at) => at === null ? first : first === null ? at : Math.min(first, at), null);
export class RoutineManager {
  private readonly file: string; private readonly disk: AutomationFile;
  private readonly now: () => number;
  private readonly options: RoutineManagerOptions;
  private routines: Routine[] = [];
  /** Written back unchanged on every save, so unrelated work never deletes a repairable row. */
  private unloadedRoutines: Routine[] = [];
  private runs: RoutineRun[] = [];
  private routineRequestReceipts: RoutineRequestReceipt[] = [];
  private webhookRunReceipts: EventRunReceipt[] = [];
  private timer: DueTimer | null = null;
  private startupRunsQueued = false;
  private startupLaunchId: string | undefined;
  private ticking = false;
  private closing = false;
  private ownerNotices: RoutineOwnerNotice[] = [];
  /** Why routines are held now (routine-holds.ts): a change between two of these pauses or frees routines. */
  private holds: RoutineHoldCause[] = [];
  private readonly failureFacts = new Map<string, RoutineFailureFacts>(); private readonly clearedStreaks: ClearedFailureStreaks = new Map(); readonly roomFailures = new RoomRunFailures(() => this.options.roomBots);
  /** Saves are refused while unreadable, so an empty state never overwrites the file; malformedAttachments: a saved list failed to load, so no clear may trust attachmentPaths(). */
  private unreadable = false; private malformedAttachments = false; private noStartOffsChecked = false; private oneConversationDefaulted = false; private turnedBackOn: Routine[] = [];
  private readonly clock = new RunClock(); private readonly slowStops = new SlowStops(() => this.now(), (threadId, state) => this.stopChanged(threadId, state));
  private frozenPending = false; private readonly behindBusy = new BehindBusy((waiting) => this.runs.some((run) => waiting.has(run.id) && this.mayStart(run) && !this.afterMessages(run)), () => this.timer?.poke());
  private readonly bootedAt: number;
  private readonly checking = new Set<string>(); private readonly progress = new RunProgressSave(() => this.file, () => this.save()); private readonly gate = createRunGate<RoutineRun>((run, signal) => this.options.prepareRun?.(cloneRun(run), signal) ?? null, () => this.tickInBackground());
  private readonly ledger: Occurrences; private readonly watch: RunWatch; private passedAt = -Infinity;

  constructor(options: RoutineManagerOptions) {
    this.options = withBoundedStops(options, this.slowStops);
    this.file = options.file ?? join(DATA_DIR, "routines.json"); this.disk = new AutomationFile(this.file, "routines");
    this.now = options.now ?? Date.now;
    this.bootedAt = this.now(); this.ledger = new Occurrences(this.file, this.now, options.home?.machine); this.watch = new RunWatch(options.turnLive);
    this.load();
  }

  /** Reads routines.json into memory; false while it is there but cannot be read, when nothing in memory is trusted or saved. */
  private load(read = readRoutineFile(this.file, this.now())): boolean {
    const before = this.unreadable;
    this.unreadable = read.state === "unreadable";
    // The file's path and a fixed reason only: its content never reaches the log.
    if (read.state === "unreadable" && !before) console.error(`routines: ${this.file} cannot be read (${read.reason}), so no routine runs until it can; it is left as it is, with a copy at ${keepUnreadableAside(this.file) ?? "no path (the copy failed)"}`);
    if (read.state === "missing") this.oneConversationDefaulted = true; if (read.state !== "ok") return read.state === "missing";
    ({ routines: this.routines, unloadedRoutines: this.unloadedRoutines, runs: this.runs, malformedAttachments: this.malformedAttachments, routineRequestReceipts: this.routineRequestReceipts,
      webhookRunReceipts: this.webhookRunReceipts, frozenPending: this.frozenPending, ownerNotices: this.ownerNotices, holds: this.holds,
      startupLaunchId: this.startupLaunchId, noStartOffsChecked: this.noStartOffsChecked, oneConversationDefaulted: this.oneConversationDefaulted } = read);
    this.disk.loaded(read.text);
    const cut = settleRestored(this.routines, this.runs, this.ledger.restoredThrough, this.now(), (routine, past) => this.advancePastOccurrence(routine, past, past)).map(cloneRun); this.ledger.restoredThrough = null; for (const run of read.spentArgs) cut.push(cloneRun(run));
    const undatedWaits = this.runs.filter((run) => run.status === "waiting" && roomGoalAwaitsPerson(run) && run.waitingSince === undefined);
    for (const run of undatedWaits) this.wait(run, run.attention);
    let restarts = 0;
    for (const run of this.runs.filter((candidate) => (candidate.status === "running" || candidate.status === "waiting") && !roomGoalAwaitsPerson(candidate))) {
      const turnRan = run.status === "running"; settleAsk(run, undefined, this.now());
      const open = run.target === "bot" ? openWork(run.threadId, this.options) : null; if (open) { run.attention = open; this.wait(run, open); continue; }
      const froze = run.threadId && turnRan ? this.options.restartCut?.(run.threadId, run.startedAt) ?? null : null; // A run waiting on hand-offs or a card keeps waiting, from when it began; one whose turn ran through a memory freeze ends.
      if (froze !== null || !requeueOnce(run, "restarted", ROUTINE_RESTARTED, this.now(), restartRetryAt(this.now(), restarts++, this.ledger.retryAfterBoot(run)))) {
        Object.assign(run, { status: "failed", error: froze ?? ROUTINE_RESTARTED, attention: undefined, finishedAt: this.now() } satisfies Partial<RoutineRun>); delete run.backupRefusals;
        if (run.target === "room-goal") run.goalStatus = "failed";
      }
      cut.push(cloneRun(run));
    }
    const pauses = pauseRestartedFailures(this.routines, this.runs, cut, this.now()), stoppedIds = new Set(pauses.cancelled.map((run) => run.id));
    const look = !this.noStartOffsChecked && this.options.moveFrozen?.() !== true;
    const back = look ? turnBackOn(this.routines, this.runs, this.holds[0], this.now(), (schedule, now) => initialOccurrence(schedule, now)) : [];
    // The look is noted with the next save: reading a file in which nothing changes writes nothing.
    if (look) { this.noStartOffsChecked = true; this.turnedBackOn = back.filter((routine) => routine.enabled); } this.ledger.observe(this.routines, this.runs.map(occurrenceRow), false)();
    const flip = !this.oneConversationDefaulted && this.options.moveFrozen?.() !== true, kept = flip ? turnOnOneConversation(this.routines) : 0; if (flip) this.oneConversationDefaulted = true; if (cut.length > 0 || back.length > 0 || kept > 0 || undatedWaits.length > 0) this.saveLater();
    for (const run of cut) {
      if (run.threadId) this.options.onRunCut?.(run);
      if (!stoppedIds.has(run.id)) this.notifyRunChanged(run);
      if (run.status === "failed") this.options.onRunFailed?.(run, pauses.alerts.get(run.id));
    }
    for (const stopped of pauses.cancelled) this.notifyRunChanged(stopped); interruptRunTurns(pauses.waited, this.options);
    return true;
  }

  /** Files every saved routine and run names, unloaded rows too; null while routines.json is unreadable or a row's attachments are malformed, so nothing can clear them. */
  attachmentPaths(): string[] | null { return this.unreadable || this.malformedAttachments ? null : attachmentPathsOf([...this.routines, ...this.unloadedRoutines, ...this.runs]); }

  /** Every routine with its health (server/routine-list.ts): the runs are read once, not once per routine. */
  listRoutines(): Routine[] { return routinesWithHealth(this.routines, this.runs, () => this.now(), this.options.limitResetWarning); }
  /** One routine as the list gives it, a copy with its health, without the others worked out: by id, or the first that passes a test put to it as it is held (which reads only what the routine itself says). */
  routineById(id: string): Routine | undefined { return this.routineWhere(held => held.id === id); }
  routineWhere(test: (held: Readonly<Routine>) => boolean): Routine | undefined { const held = this.routines.find(test); return held && this.routineWithHealth(held); }
  /** The routine as it is held now, for a look made once per message: no health worked out and no copy made, so it is only read. */
  routineHeld(id: string): Readonly<Routine> | undefined { return this.routines.find(candidate => candidate.id === id); }

  clearFrozenResultsThreads(): void {
    if (!this.frozenPending) return;
    for (const routine of this.routines) {
      if (routine.target === "bot" && routine.resultsThreadId !== undefined &&
        this.options.frozenResultsThread?.(routine.botId, routine.resultsThreadId)) delete routine.resultsThreadId;
    }
    this.frozenPending = false;
    this.saveLater();
  }

  private routineWithHealth(routine: Routine): Routine { return routineWithHealth(routine, this.runs, () => this.now(), this.options.limitResetWarning); }

  packageStamps(): Array<{ routineId: string; botId: string; enabled: boolean; stamp: RoutinePackageStamp }> {
    return this.routines.flatMap((routine) => routine.installedPackage
      ? [{ routineId: routine.id, botId: routine.botId, enabled: routine.enabled, stamp: structuredClone(routine.installedPackage) }]
      : []);
  }

  stampInstalledPackage(id: string, stamp: RoutinePackageStamp): boolean {
    const clean = loadInstalledPackage(stamp);
    if (!clean) throw new Error("Invalid routine package stamp");
    if (!this.routines.some((routine) => routine.id === id)) return false;
    this.commitMutation(() => {
      const routine = this.routines.find((candidate) => candidate.id === id)!;
      routine.installedPackage = clean;
    });
    return true;
  }

  /** Whether routines.json cannot be read, and how often stopping a turn outlasted its wait: for the app and the health report. */
  schedulerState(): { unreadable: boolean; slowStops: number } { return { unreadable: this.unreadable, slowStops: this.slowStops.count }; }
  health(cap: number): RoutineHealth[] { return routineHealthOf(this.routines, this.runs, cap); }
  /** The health report's `schedule` section (routine-schedule-report.ts), from the ledger as it is now. */
  scheduleReport(): ScheduleSection {
    const next = this.unreadable ? [] : this.routines.filter((routine) => routine.enabled && !codeFirst(routine) && routine.nextRunAt != null && !this.resetWarning(routine.schedule) && !this.targetMissing(routine))
      .map((routine) => ({ at: routine.nextRunAt!, paused: routine.target === "bot" && lanesPaused(routine, this.options.pausedText) }));
    return scheduleSection({ seq: this.ledger.sequence(this.unreadable), unreadable: this.unreadable || this.ledger.degraded, slowStops: this.slowStops.count, next, records: this.ledger.ledger.all(), boot: this.ledger.counts, now: this.now() });
  }
  /** A routine's scheduled occurrences as the ledger holds them, newest first: ids, times, counts and fixed words. */
  occurrences(routineId: string): Occurrence[] { return this.ledger.ledger.ofRoutine(routineId).sort((a, b) => b.dueAt - a.dueAt).map((record) => structuredClone(record)); }
  /** Routines an earlier version had switched off that this start turned back on, handed over once, for a line to their bots. */
  takeTurnedBackOn(): Routine[] { return this.turnedBackOn.splice(0).map(cloneRoutine); }
  /** Each routine with the next run it will really make: one whose runs are spaced out is not due for the occurrences it skips. */
  private planned(routines: readonly Routine[], paused?: (botId: string) => unknown): Routine[] { return routines.map((routine) => codeFirst(routine) || runsOnce(routine.schedule) ? routine : earliestLanePlan(routine, this.runs, (runs) => afterRunSpacing(routine, runs, this.now(), nextOccurrence), routine.target !== "bot" ? undefined : paused)); }
  private dueRuns() { return schedulableRuns(this.routines, this.runs, schedule => this.resetWarning(schedule)); }
  /** A run whose computer is still being woken is due, not waiting its turn. */ wakeHold(horizonMs = WAKE_HORIZON_MS): ReturnType<typeof dueHoldOf> { const runs = this.dueRuns(); return runs.some((run) => run.status === "queued" && this.gate.waiting(run.id)) ? { hold: true, reason: "due" } : dueHoldOf(this.planned(this.routines.filter((routine) => !this.resetWarning(routine.schedule) && !waitsForResume(routine, this.options))), runs, this.now(), horizonMs); }
  holdsSummary(botId: string, now: number, horizonMs: number): boolean {
    return wakeHoldOf(this.routines.filter(routine => routine.botId === botId && !this.resetWarning(routine.schedule)), this.dueRuns().filter(run => run.botId === botId), now, horizonMs).hold;
  }
  hasActiveRuns(): boolean { return activeRunsOf(this.dueRuns(), this.now()); }
  nextDueAt(): number | null { return nextDueOf(this.planned(this.routines.filter((routine) => !this.options.waits?.(routine.id) && !this.resetWarning(routine.schedule) && (routine.target !== "bot" || !lanesPaused(routine, this.options.pausedText))), this.options.pausedText), this.dueRuns(), this.now(), (routine) => this.options.checks?.sleepReads?.(routine) ?? "connected"); }
  listRuns(from?: number, to?: number): RoutineRun[] { return runsNewestFirst(this.runs, (run) => (from == null || run.scheduledFor >= from) && (to == null || run.scheduledFor <= to)); }
  /** The runs that began in one of these conversations or report there, as `listRuns()` gives them. */
  runsOfThreads(threadIds: ReadonlySet<string | undefined>): RoutineRun[] {
    return runsNewestFirst(this.runs, (run) => threadIds.has(run.sourceThreadId) || threadIds.has(run.resultsThreadId));
  }
  /** The run `listRuns()` lists first under this id, a copy as it gives, without every run sorted and copied to find it. */
  runById(id: string): RoutineRun | undefined { const run = runHeldById(this.runs, id); return run && cloneRun(run); } waitTenantOf(id: string | undefined): string | undefined { return id === undefined ? undefined : runHeldById(this.runs, id)?.waitTenant; }

  activeRunForBot(botId: string): RoutineRun | null {
    const run = this.runs.find((candidate) => candidate.botId === botId && ["running", "waiting"].includes(candidate.status));
    return run ? cloneRun(run) : null;
  }

  activeBotRunForBot(botId: string): RoutineRun | null {
    const run = this.runs.find(
      (candidate) => candidate.target === "bot" &&
        candidate.botId === botId &&
        ["running", "waiting"].includes(candidate.status),
    );
    return run ? cloneRun(run) : null;
  }

  checkInProgress(id: string): boolean { return this.checking.has(id); }
  routineRequestReceipt(requestId: string): RoutineRequestReceipt | null {
    const receipt = this.routineRequestReceipts.find((candidate) => candidate.requestId === requestId);
    return receipt ? { ...receipt } : null;
  }
  routineRequestReceiptOwners(): RoutineRequestOwner[] {
    return this.routineRequestReceipts.map(({ requestId, messageId, botId, threadId }) => ({
      requestId,
      messageId,
      botId,
      threadId,
    }));
  }

  /** Unsettled receipts are never count-evicted: an open card keeps its exactly-once recovery for its whole life. */
  forgetRoutineRequestReceipt(request: RoutineRequestCommit): boolean {
    const receipt = this.matchingRoutineRequestReceipt(request);
    if (!receipt) return false;
    const index = this.routineRequestReceipts.indexOf(receipt);
    this.commitMutation(() => {
      this.routineRequestReceipts.splice(index, 1);
    });
    return true;
  }

  forgetRoutineRequestReceiptsForThread(threadId: string): number {
    const kept = this.routineRequestReceipts.filter((receipt) => receipt.threadId !== threadId);
    const removed = this.routineRequestReceipts.length - kept.length;
    if (removed === 0) return 0;
    this.commitMutation(() => {
      this.routineRequestReceipts = kept;
    });
    return removed;
  }

  reconcileRoutineRequestReceipts(reachable: readonly RoutineRequestOwner[]): number {
    const kept = reachableRoutineReceipts(this.routineRequestReceipts, reachable);
    const removed = this.routineRequestReceipts.length - kept.length;
    if (removed === 0) return 0;
    this.commitMutation(() => {
      this.routineRequestReceipts = kept;
    });
    return removed;
  }

  isActiveThread(threadId: string): boolean {
    return this.runs.some(
      (run) => run.threadId === threadId && ["running", "waiting"].includes(run.status),
    );
  }

  runForThread(threadId: string): RoutineRun | null {
    const run = this.runs.findLast((candidate) => candidate.threadId === threadId && ["running", "waiting"].includes(candidate.status)) ??
      this.runs.findLast((candidate) => candidate.threadId === threadId);
    return run ? cloneRun(run) : null;
  }

  noteReport(id: string, report: RoutineRunReport | undefined): RoutineRun | null {
    const run = this.runs.find((candidate) => candidate.id === id);
    if (!run) return null;
    const newPost = report?.state === "posted" && !(run.report?.state === "posted" && run.report.messageId === report.messageId);
    const newDelivery = newPost || (report?.state === "quiet" && report.postedElsewhere === true && !(run.report?.state === "quiet" && run.report.postedElsewhere === true));
    if (newPost && run.webhookId && run.eventSource !== "wait") this.options.rememberEventReport?.(run, report.threadId);
    if (newPost && this.options.rememberReportedThread && !run.webhookId) {
      const routine = this.routines.find((candidate) => candidate.id === run.routineId && candidate.botId === run.botId && candidate.target === "bot");
      if (routine && routine.lastReportedThreadId !== report.threadId) {
        routine.lastReportedThreadId = report.threadId;
        this.emitRoutine(routine);
      }
    }
    const fired = newDelivery ? noteAlertOnce(this.routines.find((candidate) => candidate.id === run.routineId), run, report, this.runs, this.now()) : null;
    if (report) run.report = report;
    else delete run.report;
    try { this.saveLater(); } finally { this.emitRun(run); if (fired) { for (const cancelled of fired.cancelled) this.emitRun(cancelled); interruptRunTurns(fired.waited, this.options); this.emitRoutine(fired.routine); } }
    return cloneRun(run);
  }

  create(input: RoutineInput, request?: RoutineRequestCommitFor<"create">, reservedId?: string): Routine {
    this.assertWritable();
    if (request) {
      const receipt = this.matchingRoutineRequestReceipt(request);
      if (receipt) {
        const committed = this.routines.find((routine) => routine.id === receipt.resultId);
        if (committed) return this.routineWithHealth(committed);
        throw new Error("This routine request was already applied");
      }
    }
    const at = this.now();
    if (reservedId && this.routineHeld(reservedId)) throw new Error("Routine already exists");
    const clean = sanitizeInput(input, at, undefined, true);
    if (clean.enabled) this.checkReset(clean.schedule);
    clean.schedule = this.timedSchedule(clean.schedule);
    if (routineBots(clean).some((botId) => this.targetMissing({ ...clean, botId }))) throw new Error(this.missingTargetMessage(clean.target)); for (const botId of routineBots(clean)) refuseKeptComputer({ ...clean, botId }, this.options.teamComputer);
    const nextRunAt = clean.enabled ? initialOccurrence(clean.schedule, at) : null;
    if (clean.schedule.type === "interval" && clean.enabled && nextRunAt === null) {
      throw new Error("This interval has no future runs. Choose a later end date or turn it off.");
    }
    const routine: Routine = { ...clean, id: reservedId ?? randomUUID(),
      ...(request ? { useLentComputer: undefined } : {}),
      // Only a confirmed chat card supplies `request`: the calendar API cannot pick an arbitrary transcript.
      sourceThreadId: request?.threadId,
      nextRunAt,
      createdAt: at, editedAt: at,
      updatedAt: at,
    };
    const discardResults = applyResultsInput(this.options, routine, input.resultsThreadId);
    this.commitMutation(() => {
      this.routines.unshift(routine);
      if (request) this.rememberRoutineRequest(request, routine.id, at);
    }, discardResults);
    this.emitRoutine(routine);
    return this.routineWithHealth(routine);
  }

  /** Routines and runs another server holds, under their own ids: `apply` edits the lists, which are saved whole or not at all. */
  adopt(apply: (held: { routines: Routine[]; runs: RoutineRun[] }) => Routine[]): void { this.assertWritable(); let changed: Routine[] = []; this.commitMutation(() => { changed = apply({ routines: this.routines, runs: this.runs }); }); for (const routine of changed) this.emitRoutine(routine); }

  update(id: string, patch: Partial<RoutineInput>, request?: RoutineRequestCommitFor<"update" | "pause" | "resume">, undo = false): Routine | null {
    this.assertWritable();
    if (request) {
      const receipt = this.matchingRoutineRequestReceipt(request);
      if (receipt) {
        const committed = this.routines.find((routine) => routine.id === receipt.resultId);
        return committed ? this.routineWithHealth(committed) : null;
      }
    }
    const routine = this.routines.find((r) => r.id === id);
    if (!routine) return null;
    const now = this.now();
    const clean = sanitizeInput({
      name: patch.name ?? routine.name,
      prompt: patch.prompt ?? routine.prompt,
      target: patch.target ?? routine.target,
      botId: patch.botId ?? routine.botId, botIds: updatedRoutineBots(routine, patch),
      groupId: Object.hasOwn(patch, "groupId") ? patch.groupId : routine.groupId, mentions: Object.hasOwn(patch, "mentions") ? patch.mentions : patch.prompt != null && patch.prompt !== routine.prompt ? null : routine.mentions,
      runOn: patch.runOn ?? routine.runOn, useLentComputer: Object.hasOwn(patch, "useLentComputer") && !request ? patch.useLentComputer : routine.useLentComputer, // Security: a chat card never changes it.
      enabled: patch.enabled ?? routine.enabled,
      schedule: patch.schedule ? mergeScheduleUpdate(routine.schedule, patch.schedule) : routine.schedule,
      durationMinutes: patch.durationMinutes ?? routine.durationMinutes,
      maxAiRunsPerDay: Object.hasOwn(patch, "maxAiRunsPerDay") ? patch.maxAiRunsPerDay : routine.maxAiRunsPerDay,
      timeoutMinutes: Object.hasOwn(patch, "timeoutMinutes") ? patch.timeoutMinutes : routine.timeoutMinutes,
      attachments: patch.attachments ?? routine.attachments,
      continuity: patch.continuity ?? routine.continuity, sameConversation: patch.sameConversation ?? routine.sameConversation, pauseAfterFiring: Object.hasOwn(patch, "pauseAfterFiring") ? patch.pauseAfterFiring : routine.pauseAfterFiring,
      modelSelection: Object.hasOwn(patch, "modelSelection") ? patch.modelSelection : routine.modelSelection,
      overlap: Object.hasOwn(patch, "overlap") ? patch.overlap : routine.overlap,
      runOnStartup: patch.runOnStartup ?? routine.runOnStartup, misfire: Object.hasOwn(patch, "misfire") ? patch.misfire : routine.misfire, catchUpMaxMinutes: Object.hasOwn(patch, "catchUpMaxMinutes") ? patch.catchUpMaxMinutes : routine.catchUpMaxMinutes, pushLine: Object.hasOwn(patch, "pushLine") ? patch.pushLine : routine.pushLine,
      checks: Object.hasOwn(patch, "checks") ? patch.checks : routine.checks, accounts: Object.hasOwn(patch, "accounts") ? patch.accounts : routine.accounts,
      script: Object.hasOwn(patch, "script") ? patch.script : undefined,
      access: Object.hasOwn(patch, "access") ? patch.access : routine.access,
      deliver: Object.hasOwn(patch, "deliver") ? patch.deliver : routine.deliver, computer: Object.hasOwn(patch, "computer") ? patch.computer : routine.computer,
    }, now, Object.hasOwn(patch, "script") ? undefined : routine.script);
    if (patch.schedule || patch.enabled) this.checkReset(clean.schedule);
    clean.schedule = this.timedSchedule(clean.schedule, routine.id);
    if (routineBots(clean).some((botId) => this.targetMissing({ ...clean, botId }))) throw new Error(this.missingTargetMessage(clean.target)); if (patch.computer || clean.botId !== routine.botId || patch.botIds) for (const botId of routineBots(clean)) refuseKeptComputer({ ...clean, botId }, this.options.teamComputer);
    if ((clean.schedule.type === "event") !== (routine.schedule.type === "event")) throw new Error("Create a separate automation to switch between event and timed schedules");
    const scheduleChanged = JSON.stringify(clean.schedule) !== JSON.stringify(routine.schedule);
    const previousScript = routine.scriptRun && scriptIdentity(routine);
    const enabledChanged = clean.enabled !== routine.enabled;
    if (enabledChanged && clean.enabled && clean.schedule.type === "once" && clean.schedule.at <= now) throw new RoutineScheduleError("Its time has passed. Edit it to pick a new time.");
    const nextRunAt = !clean.enabled ? null : scheduleChanged || enabledChanged
      ? initialOccurrence(clean.schedule, now)
      : routine.nextRunAt;
    if (clean.schedule.type === "interval" && clean.enabled && nextRunAt === null) {
      throw new Error("This interval has no future runs. Choose a later end date or turn it off.");
    }
    const destination = { ...routine, ...clean };
    if (destination.botId !== routine.botId) delete destination.resultsThreadId;
    const discardResults = applyResultsInput(this.options, destination, patch.resultsThreadId);
    let stopped: ReturnType<typeof cancelUnfinishedRuns> | undefined, clearedLent: RoutineRun[] = [];
    this.commitMutation(() => {
      if (routine.botId !== clean.botId || routine.target !== clean.target) delete routine.lastReportedThreadId; if (needsOtherApps(routine, clean)) delete routine.signedOut;
      Object.assign(routine, clean, {
        resultsThreadId: destination.resultsThreadId,
        nextRunAt,
        // updatedAt doubles as the confirmation cards' optimistic revision: keep it monotonic within one ms.
        updatedAt: Math.max(now, routine.updatedAt + 1),
      }); routine.editedAt = routine.updatedAt; if (request && patch.script) routine.scriptFromChat = true; else if (!request && !undo && patch.prompt !== undefined) delete routine.scriptFromChat;
      delete routine.pausedForFailures; delete routine.failedInRow; this.clearedStreaks.delete(id); if (patch.enabled !== undefined) { delete routine.heldFor; delete routine.pausedAfterFiringAt; }
      for (const key of ["botIds", "maxAiRunsPerDay", "mentions", "continuity", "sameConversation", "pauseAfterFiring", "modelSelection", "overlap", "runOnStartup", "pushLine", "accounts", "access", "deliver", "computer", "useLentComputer", "misfire", "catchUpMaxMinutes"] as const) if (!clean[key]) delete routine[key]; const noLent = routine.sourceThreadId !== undefined || routine.installedPackage !== undefined; if (noLent) delete routine.useLentComputer; if (clean.useLentComputer !== true || !clean.enabled || noLent) clearedLent = clearQueuedLent(this.runs, routine.id);
      if (!codeFirst(clean)) for (const key of ["checks", "checkedAt", "checkTrouble", "checkTroubleCode", "wakeAt"] as const) delete routine[key];
      if (!clean.checks) delete routine.checks;
      if (!clean.script) delete routine.script;
      if (previousScript && previousScript !== scriptIdentity(routine)) delete routine.scriptRun;
      if (Object.hasOwn(patch, "timeoutMinutes") && patch.timeoutMinutes == null) delete routine.timeoutMinutes;
      if (enabledChanged && clean.enabled) markRunsHandled(this.runs, routine.id);
      if (patch.enabled === false) stopped = cancelUnfinishedRuns(this.runs, routine.id, this.now(), "paused");
      if (request) this.rememberRoutineRequest(request, routine.id, now);
    }, discardResults);
    for (const run of stopped?.cancelled ?? []) this.emitRun(run); for (const run of clearedLent) if (run.status === "queued") this.emitRun(run);
    interruptRunTurns(stopped?.waited ?? [], this.options);
    this.emitRoutine(routine);
    return this.routineWithHealth(routine);
  }

  remove(id: string, request?: RoutineRequestCommitFor<"delete">): boolean {
    this.assertWritable();
    if (request && this.matchingRoutineRequestReceipt(request)) return true;
    const at = this.routines.findIndex((r) => r.id === id);
    if (at === -1) return false;
    const changedRuns: RoutineRun[] = [];
    let stopped: ReturnType<typeof cancelUnfinishedRuns> | undefined;
    this.commitMutation(() => {
      this.routines.splice(at, 1);
      for (const run of this.runs) {
        if (run.routineId !== id || run.status === "queued" || run.status === "waiting" || run.seenAt || !isRoutineProblemRun(run)) continue;
        run.seenAt = this.now();
        changedRuns.push(run);
      }
      stopped = cancelUnfinishedRuns(this.runs, id, this.now(), "deleted");
      if (request) this.rememberRoutineRequest(request, id, this.now());
    });
    for (const run of [...stopped!.cancelled, ...changedRuns]) this.emitRun(run);
    interruptRunTurns(stopped!.waited, this.options);
    this.options.emit?.({ kind: "routine.deleted", routineId: id });
    return true;
  }

  /** A deleted bot's schedules go with it, or with `routineId` that one only (one person's alone, gone as they leave a team): each is removed, its unfinished runs stop, and its run history is dropped. */
  removeForBot(botId: string, routineId?: string) {
    for (const routine of this.routines.filter((candidate) => candidate.botId === botId && (routineId === undefined || candidate.id === routineId))) this.remove(routine.id);
    const dropped = routineId === undefined ? this.routines.filter((routine) => routine.botId !== botId && routine.botIds?.includes(botId)) : []; if (dropped.length) { this.commitMutation(() => dropRoutineBot(dropped, botId)); for (const routine of dropped) this.emitRoutine(routine); }
    for (const run of this.runs) {
      if (run.botId !== botId || (routineId !== undefined && run.routineId !== routineId) || !["queued", "running", "waiting"].includes(run.status)) continue;
      run.status = "cancelled";
      if (run.target === "room-goal") run.goalStatus = "stopped";
      run.attention = undefined;
      run.finishedAt = this.now();
      run.error = routineId === undefined ? "The assigned bot was deleted" : "The routine was deleted"; clearScriptArgs(run);
      this.emitRun(run);
      interruptRunTurns([run], this.options);
    }
    const kept = this.runs.filter((run) => run.botId !== botId || (routineId !== undefined && run.routineId !== routineId));
    if (kept.length !== this.runs.length) this.commitMutation(() => { this.runs = kept; });
  }

  disableForGroup(groupId: string) {
    let changed = false;
    for (const routine of this.routines) {
      if (routine.target === "bot" || routine.groupId !== groupId || (!routine.enabled && !routine.heldFor)) continue;
      delete routine.heldFor;
      routine.enabled = false;
      routine.nextRunAt = null;
      routine.updatedAt = Math.max(this.now(), routine.updatedAt + 1);
      this.emitRoutine(routine);
      changed = true;
    }
    for (const run of this.runs) {
      if (run.target === "bot" || run.groupId !== groupId || !["queued", "running", "waiting"].includes(run.status)) continue;
      run.status = "cancelled";
      if (run.target === "room-goal") run.goalStatus = "stopped";
      run.attention = undefined;
      run.finishedAt = this.now();
      run.error = "The assigned room was deleted"; clearScriptArgs(run);
      this.emitRun(run);
      if (run.threadId) {
        void this.options.interruptGoal?.(groupId, run.threadId).catch(() => {});
      }
      changed = true;
    }
    if (changed) this.saveLater();
  }

  runNow(id: string, request?: RoutineRequestCommitFor<"run_now">, args?: RoutineScriptJson): RoutineRun | null {
    if (this.closing) return null;
    if (request) {
      const receipt = this.matchingRoutineRequestReceipt(request);
      if (receipt) {
        const committed = this.runs.find((run) => run.id === receipt.resultId);
        return committed ? cloneRun(committed) : null;
      }
    }
    const routine = this.routines.find((r) => r.id === id);
    if (!routine) return null; if (args !== undefined) assertArgsRun(routine, this.runs, this.checking);
    let run!: RoutineRun;
    const allocations: ResultsThreadAllocation[] = [], others: RoutineRun[] = [];
    const previousDestination = routine.resultsThreadId;
    this.commitMutation(() => {
      run = this.newRun(routine, this.now(), true, allocations, request?.threadId ?? routine.sourceThreadId); for (const botId of routineBots(routine).slice(1)) others.push(this.newRun(routine, this.now(), true, allocations, undefined, botId));
      if (request) run.sourceThreadId = request.threadId;
      if (request) this.rememberRoutineRequest(request, run.id, this.now()); if (args !== undefined) { Object.assign(run, { scriptArgsProvided: true as const, scriptArgs: args, scriptArgsDefinition: scriptIdentity(routine) }); holdArgsRun(run.id); }
    }, () => this.discardResultsThreads(allocations));
    if (routine.resultsThreadId !== previousDestination) this.emitRoutine(routine);
    for (const one of [run, ...others]) this.emitRun(one);
    queueMicrotask(() => this.tickInBackground());
    return cloneRun(run);
  }

  enqueueEvent(id: string, value: unknown, origin?: EventOrigin): { id: string } {
    this.assertWritable();
    return enqueueAutomationEvent(id, value, { origin, now: this.now(), runs: this.runs, receipt: (key, delivery) => this.webhookRunReceipt(key, delivery), routine: key => this.routines.find(r => r.id === key), missing: r => this.targetMissing(r), commit: run => this.commitEvent(run, run.deliveryId!, () => { this.runs.push(run); }) });
  }

  webhookRunReceipt(webhookId: string, deliveryId: string): { id: string } | null {
    return eventReceipt(this.webhookRunReceipts, this.runs, webhookId, deliveryId, this.now());
  }

  enqueueWebhook(input: {
    webhookId: string; webhookName: string; prompt: string; botId: string; runOn: RoutineRunOn; deliveryId: string; receivedAt: number;
    eventSource?: "app" | "wait"; waitSetBy?: "owner" | "person"; waitLends?: boolean; waitTenant?: string; sameConversation?: boolean; byPerson?: boolean; ownInstructions?: boolean;
    /** Where the run reports, instead of the event's own results chat. */
    resultsThreadId?: string;
  }): { id: string } {
    this.assertWritable();
    const existing = this.webhookRunReceipt(input.webhookId, input.deliveryId);
    if (existing) return existing;
    if (this.targetMissing({ target: "bot", botId: input.botId })) {
      throw Object.assign(new Error("The assigned MAUS no longer exists"), { status: 410 });
    }
    const run: RoutineRun = {
      id: randomUUID(), routineId: input.webhookId, routineName: input.webhookName, prompt: input.prompt, target: "bot",
      botId: input.botId, runOn: input.runOn, scheduledFor: input.receivedAt, status: "queued", manual: false,
      triggerSource: "webhook", webhookId: input.webhookId, deliveryId: input.deliveryId, attachments: [], createdAt: this.now(),
      resultsThreadId: input.resultsThreadId ?? this.options.eventResultsThread?.(input), ...(input.eventSource ? { eventSource: input.eventSource } : {}), ...(input.eventSource === "wait" && input.waitSetBy ? { waitSetBy: input.waitSetBy } : {}), ...(input.eventSource === "wait" && input.waitLends ? { waitLends: true as const } : {}), ...(input.eventSource === "wait" && input.waitTenant ? { waitTenant: input.waitTenant } : {}), ...(input.sameConversation ? { sameConversation: true } : {}), ...(input.byPerson ? { byPerson: true } : {}), ...(input.ownInstructions ? { ownInstructions: true as const } : {}),
    };
    this.commitEvent(run, input.deliveryId, () => { this.runs.push(run); });
    return cloneRun(run);
  }

  /** Adds an outside event to its trigger's run that has not started yet, so a burst becomes one run. Null when there
   *  is no such run with the same conversation setting, or `merge` declines (the run is full). */
  mergeIntoQueuedRun(webhookId: string, deliveryId: string, sameConversation: boolean, merge: (prompt: string) => string | null, resultsThreadId?: string): { id: string } | null {
    this.assertWritable();
    const existing = this.webhookRunReceipt(webhookId, deliveryId);
    if (existing) return existing;
    const run = this.runs.findLast((candidate) => candidate.webhookId === webhookId && candidate.status === "queued" && !candidate.threadId && (candidate.sameConversation === true) === sameConversation && (!resultsThreadId || candidate.resultsThreadId === resultsThreadId));
    const merged = run?.prompt === undefined ? null : merge(run.prompt);
    if (!run || merged === null) return null;
    const before = run.prompt;
    this.commitEvent(run, deliveryId, () => { run.prompt = merged; }, () => { run.prompt = before; });
    return { id: run.id };
  }

  private commitEvent(run: RoutineRun, deliveryId: string, apply: () => void, revert?: () => void): void {
    const previousReceipts = this.webhookRunReceipts;
    const acceptedAt = this.now(), receipts = previousReceipts.filter(receipt => receipt.acceptedAt >= acceptedAt - EVENT_RETRY_WINDOW_MS);
    // Never evict a promised retry identity to admit fresh work.
    if (receipts.length >= MAX_EVENT_RECEIPTS) throw Object.assign(new Error("Webhook retry history is full; try again later"), { status: 429 });
    receipts.push({ webhookId: run.webhookId!, deliveryId, runId: run.id, acceptedAt, ...(run.event ? { code: true as const } : {}) });
    const previousRuns = this.runs.slice();
    apply();
    this.webhookRunReceipts = receipts;
    try { this.save(); }
    catch (error) {
      // Keep the live run objects tick() may be awaiting, not cloned snapshots.
      this.runs = previousRuns;
      this.webhookRunReceipts = previousReceipts;
      revert?.();
      throw error;
    }
    this.emitRun(run);
    queueMicrotask(() => this.tickInBackground());
  }

  activeWebhookRunCount(webhookId: string): number {
    return this.runs.filter(
      (run) => run.webhookId === webhookId && ["queued", "running", "waiting"].includes(run.status),
    ).length;
  }

  cancelQueuedWebhook(webhookId: string, message: string): void {
    let changed = false;
    for (const run of this.runs) {
      if (run.webhookId !== webhookId || run.status !== "queued") continue;
      run.status = "cancelled";
      run.attention = undefined;
      run.finishedAt = this.now();
      run.error = message.slice(0, 500);
      this.emitRun(run);
      changed = true;
    }
    if (changed) this.saveLater();
  }

  async cancelRun(id: string, reason?: string): Promise<RoutineRun | null> {
    const run = this.runs.find((r) => r.id === id);
    if (!run || !["queued", "running", "waiting"].includes(run.status)) return null;
    run.status = "cancelled";
    if (run.target === "room-goal") run.goalStatus = "stopped";
    run.attention = undefined;
    run.finishedAt = this.now();
    if (reason) run.error = reason; clearScriptArgs(run);
    try {
      this.saveLater();
    } finally {
      this.emitRun(run);
      if (run.threadId) await (run.target === "bot" ? this.options.interruptTurn?.(run.botId, run.threadId) : this.options.interruptGoal?.(run.groupId, run.threadId))?.catch(() => {});
      queueMicrotask(() => this.tickInBackground());
    }
    return cloneRun(run);
  }

  markSeen(id: string): RoutineRun | null {
    const run = this.runs.find((r) => r.id === id);
    if (!run) return null;
    if (!run.seenAt) {
      run.seenAt = this.now();
      this.saveLater();
      this.emitRun(run);
    }
    return cloneRun(run);
  }

  markAllSeen(visible: (run: RoutineRun) => boolean = () => true): RoutineRun[] {
    const due = (run: RoutineRun) => !run.seenAt && isRoutineProblemRun(run) && visible(run);
    if (!this.runs.some(due)) return [];
    const stampAt = this.now();
    const updated: RoutineRun[] = [];
    this.commitMutation(() => {
      for (const run of this.runs.filter(due)) {
        run.seenAt = stampAt;
        updated.push(run);
      }
    });
    for (const run of updated) this.emitRun(run);
    return updated.map(cloneRun);
  }

  /** The computer's clock moved to another time zone (a Cloud took its owner's): a daily or weekly time, or an interval
   * kept to some days or hours, now falls at another instant. A cron rule names its own zone, a one-time run is an
   * instant and a plain interval counts elapsed time, so those keep theirs. Returns how many moved. */
  rescheduleLocalTimes(): number {
    return this.keepChanged(rescheduledLocalTimes(this.routines, this.now())).length;
  }

  /** The engines' reset times changed: each limit-reset routine that is on takes its engine's new time, once the run it owes a passed reset was made (limit-reset-owed.ts). */
  retimeLimitResets(): number {
    const moved = this.routines.filter((routine) => {
      if (!routine.enabled || routine.schedule.type !== "limit_reset" || limitResetRunOwed(routine, this.runs, this.now())) return false;
      const schedule = this.timedSchedule(routine.schedule, routine.id);
      if (schedule.type !== "limit_reset" || (schedule.at === routine.schedule.at && schedule.at === routine.nextRunAt)) return false;
      routine.schedule = schedule;
      routine.nextRunAt = schedule.at;
      return true;
    });
    return this.keepChanged(moved).length;
  }
  private keepChanged(changed: Routine[]): Routine[] { if (changed.length) this.saveLater(); for (const routine of changed) this.emitRoutine(routine); return changed; }
  /** An app the routine needs is signed out, or (`clearSignedOut`) it waits for that app no longer. True when that changed something. */
  setSignedOut(routineId: string, app: SignedOutApp): boolean { return this.keepChanged(markSignedOut(this.routines, routineId, app, this.now())).length > 0; } clearSignedOut(routineId: string, app: string, works: boolean): boolean { return this.keepChanged(clearSignedOut(this.routines, routineId, app, works)).length > 0; }
  /** The person signed in to an app again, which made account `to` of it: the routines set up on `from` read that one. Their ids. Throws when they can't be read or saved: then none does. */
  accountReplaced(app: string, from: string, to: string): string[] { this.assertWritable(); const ids = readingAs(this.routines, app, from).map(({ id }) => id); if (ids.length) this.adopt(({ routines }) => replaceAccount(routines, app, from, to)); return ids; }

  /** Switches off every routine and webhook its author may no longer have run: before each pass, and as access changes. */ endBarred(): void { const { barred, moveFrozen, endBarredWebhooks } = this.options; if (!barred || this.unreadable || moveFrozen?.()) return; const off = barredRoutines(this.routines, this.runs, barred); try { if (off.length) this.stopRuns(BARRED_WHILE_RUNNING, () => switchOff(off, this.runs, this.now()), off); } finally { endBarredWebhooks?.(); } } /** Ends the unfinished runs of webhooks that were switched off, the one going on now included. */ endWebhookRuns(ids: readonly string[], message: string): void { this.stopRuns(message, () => endRuns(ids, this.runs, this.now(), message)); } private stopRuns(message: string, end: () => EndedRuns, off: readonly Routine[] = []): void { let ended!: EndedRuns; this.commitMutation(() => { ended = end(); }); for (const run of ended.cancelled) this.emitRun(run); interruptRunTurns(ended.waited, this.options); for (const routine of off) this.emitRoutine(routine); for (const run of ended.running) this.cancelRun(run.id, message).catch((error) => console.error("routines: a stopped run was not saved", error)); } /** Bots were resumed, or a usage cap was raised or removed: the one-time runs that waited for that start now. */ endWaits(): void { const now = this.now(), waited = this.unreadable ? [] : postponedRoutines(this.routines, this.runs, this.passedAt, this.options); if (waited.length) this.commitMutation(() => { for (const routine of waited) dueFrom(routine, now); }); for (const routine of waited) this.emitRoutine(routine); }
  /** Why routines wait now (routine-holds.ts). Returns the causes that began and paused a routine, for one line to the owner. */
  holdFor(causes: readonly RoutineHoldCause[]): RoutineHoldCause[] {
    const after = holdCauses(causes);
    if (this.unreadable || after.join() === this.holds.join()) return [];
    let held: AppliedHolds<Routine, RoutineRun> | undefined;
    this.commitMutation(() => { held = applyHolds(this.routines, this.runs, this.holds, after, this.now(), (schedule, now) => initialOccurrence(schedule, now)); for (const run of held!.cancelled) clearScriptArgs(run); this.holds = after; });
    for (const run of held!.cancelled) this.emitRun(run);
    for (const routine of [...held!.paused, ...held!.resumed]) this.emitRoutine(routine);
    return held!.paused.length ? held!.began : [];
  }

  /** Moves only the next run to `until`; the runs after it keep their schedule. A limit-reset routine has no time to move. */ deferNextRun(id: string, until: number): Routine | null {
    const routine = this.routines.find((candidate) => candidate.id === id);
    if (!routine) return null;
    if (!routine.enabled || routine.nextRunAt === null || routine.nextRunAt >= until || routine.schedule.type === "limit_reset") return this.routineWithHealth(routine);
    this.commitMutation(() => {
      if (routine.schedule.type === "once") routine.schedule = { type: "once", at: until };
      routine.nextRunAt = until;
    });
    this.emitRoutine(routine);
    return this.routineWithHealth(routine);
  }
  resetWarning(schedule: { type: string; engine?: string }): string | undefined { return schedule.type === "limit_reset" && schedule.engine ? this.options.limitResetWarning?.(schedule.engine) : undefined; }
  /** Asked only where it is switched on or given its schedule: an import, a copy and the clean-up after a member who left must still go through. */ private checkReset(schedule: RoutineSchedule): void { const warning = this.resetWarning(schedule); if (warning) throw new RoutineScheduleError(warning); }
  private timedSchedule(schedule: RoutineSchedule, routineId?: string, ranFor?: number): RoutineSchedule {
    if (schedule.type !== "limit_reset") return schedule;
    if (this.resetWarning(schedule)) return { ...schedule, at: null };
    const last = ranFor ?? (routineId ? this.runs.findLast((run) => run.routineId === routineId && run.triggerSource === "schedule")?.scheduledFor : undefined);
    return { ...schedule, at: limitResetOccurrence(this.options.limitResetAt?.(schedule.engine) ?? null, last) };
  }

  get isTicking(): boolean { return this.ticking; }
  /** A script is running (a routine's check or an event's code): its result is saved when it ends, outside any pass. */
  get isChecking(): boolean { return this.checking.size > 0; }
  private tickInBackground(): void { this.tick().catch((error) => console.error("routines: a scheduler pass failed", error)); }

  start() {
    if (this.closing || this.timer) return;
    if (!this.startupRunsQueued) this.startupRunsQueued = this.queueStartupRuns();
    this.timer = startDueTimer({ run: () => this.tick(), now: this.now, onError: (error) => console.error("routines: a scheduler pass failed", error),
      next: () => this.unreadable ? this.now() + UNREADABLE_RETRY_MS : earliest(schedulerDueOf(this.routines, this.dueRuns(), this.now(), this.bootedAt + CHECK_BOOT_HOLD_MS, (routine) => this.targetMissing(routine) || !!this.resetWarning(routine.schedule) || waitsForResume(routine, this.options)), this.ledger.beatDueAt(), this.watch.dueAt(this.runs, this.now())) });
  }
  botChanged(): void { this.behindBusy.look(); }
  /** For how long the bot's longest waiting run that could start now has waited; 0 when there is none, and during a pass, which may be held up by another run's start. */ runWaited(botId: string): number { return this.ticking || !this.timer ? 0 : Math.max(0, ...this.runs.filter((run) => run.botId === botId && run.target === "bot" && this.behindBusy.has(run.id) && this.mayStart(run)).map((run) => this.now() - (run.deferredAt ?? this.now()))); }
  stop() {
    this.timer?.stop(); this.timer = null; this.behindBusy.stop();
    try { this.progress.flush(); } catch (error) { console.error("routines: could not save run progress", error); }
  }

  /** At shutdown: a run whose turn the shutdown cuts stays running on disk, for the next start to pick up once. */
  close() {
    this.closing = true; this.progress.atOnce();
    this.stop(); this.ledger.close();
  }

  private queueStartupRuns(): boolean {
    if (this.options.skipStartupRuns) return true;
    const launchId = this.options.launchId, now = this.now();
    if (launchId !== undefined && launchId === this.startupLaunchId) return true;
    const flagged = this.routines.filter((routine) =>
      routine.enabled && routine.runOnStartup && !this.resetWarning(routine.schedule) && routine.schedule.type !== "event" && routine.schedule.type !== "once" &&
      (routine.schedule.type !== "interval" || routine.schedule.endsAt === undefined || now <= routine.schedule.endsAt));
    const free = new Map(flagged.map((routine) => [routine.id, freeLaneBots(routine, this.runs)]));
    const marked = flagged.filter((routine) =>
      !willCatchUp(routine, now) && free.get(routine.id)!.length > 0);
    if (marked.length === 0 && launchId === undefined) return true;
    const previousLaunchId = this.startupLaunchId, decision = startupDecision(launchId, previousLaunchId, now), runs: RoutineRun[] = [], allocations: ResultsThreadAllocation[] = [];
    try {
      this.commitMutation(() => {
        if (decision.run && decision.marker !== undefined) this.startupLaunchId = decision.marker;
        for (const routine of marked) {
          const startup = (botId = routine.botId) => Object.assign(this.newRun(routine, now, false, allocations, undefined, botId), { triggerSource: "startup" as const });
          if (!decision.run) { runs.push(recordSkip(this.runs, startup, { behind: decision.behind(routine.id), why: "routines.server.part.restartedSoon" }, now, now).row); continue; }
          const first = runs.length;
          for (const botId of free.get(routine.id)!) runs.push(startup(botId));
          if (routine.nextRunAt != null && routine.nextRunAt <= now) {
            const plan = planOccurrence(routine, now, this.options.home?.cloud === true);
            if (routine.misfire === "skip" && plan.fields.status === "missed") for (const botId of free.get(routine.id)!) {
              runs.push(Object.assign(this.newRun(routine, plan.scheduledFor, false, allocations, undefined, botId), plan.fields));
            }
            this.advancePastOccurrence(routine, now, plan.through);
          }
          for (const run of runs.slice(first)) run.routineRevision = routine.updatedAt;
        }
      }, () => {
        this.startupLaunchId = previousLaunchId;
        this.discardResultsThreads(allocations);
      });
    } catch (error) {
      console.error("routines: could not queue startup runs", error);
      return false;
    }
    for (const routine of marked) this.emitRoutine(routine);
    for (const run of runs) this.emitRun(run);
    return true;
  }

  async tick(): Promise<void> {
    if (this.closing || this.ticking || this.options.draining?.()) return;
    this.ticking = true; this.behindBusy.passBegins();
    // A queued run's wait crosses its next minute each pass it is seen so; those marks ride the pass's next whole write, together, not one per run (server/save-batch.ts).
    let batched = false;
    const openSaves = () => { if (!batched) { beginSaves(); batched = true; } }, closeSaves = () => { if (batched) { endSaves(); batched = false; } };
    try {
      const now = this.now(); this.gate.sweep((id) => this.dueRuns().some((run) => run.id === id && run.status === "queued"));
      if (this.unreadable) {
        const read = readRoutineFile(this.file, now);
        if (read.state === "unreadable" || this.options.restartsToReload?.() === true) return;
        this.load(read); this.startupRunsQueued = this.queueStartupRuns();
        this.options.onReadable?.(); for (const routine of this.routines) this.emitRoutine(routine);
      }
      this.endBarred(); for (const threadId of this.slowStops.sweep()) interruptRunTurns(this.runs.filter((run) => run.threadId === threadId).slice(-1), this.options);
      this.ledger.beat(); for (const run of this.watch.lost(this.runs, now)) this.settleFailure(run, ROUTINE_TURN_GONE, {});
      for (const run of this.runs) {
        const over = runOverLimit(run, this.clock, now), ended = wakeRetryEnded(run, now, this.routines.find((routine) => routine.id === run.routineId)); if (ended !== null) { this.failRun(run, ended); continue; }
        if (over) await this.stopRun(Object.assign(run, over.codes), over.text, "limit-reached");
      }
      const timers = dueTimeouts(this.routines, this.runs, now);
      if (timers.due.length || timers.ended.length) this.commitMutation(() => {
        timers.ended.forEach(consumeCheckpoint); this.runs.push(...timers.due);
      });
      for (const routine of timers.ended) this.emitRoutine(routine);
      const isDue = (routine: Routine) => routine.schedule.type !== "event" && !this.closing && routine.enabled && !this.options.waits?.(routine.id) && !this.targetMissing(routine) && !this.resetWarning(routine.schedule) && !waitsForResume(routine, this.options) && (!codeFirst(routine)
        ? routine.nextRunAt != null && routine.nextRunAt <= now
        : now >= this.bootedAt + CHECK_BOOT_HOLD_MS && [routine.nextRunAt, routine.wakeAt].some((at) => at != null && at <= now));
      // An unanswered wait gives way to its routine's next occurrence, which would otherwise be skipped behind it.
      for (const routine of this.routines.filter(isDue)) {
        if (codeFirst(routine) || runsOnce(routine.schedule) || !runsDueOccurrence(routine, now, routine.nextRunAt != null && this.passedAt >= routine.nextRunAt)) continue;
        const stale = this.runs.filter((run) => run.routineId === routine.id && supersededBy(routine.nextRunAt!, run, this.options.handedOffWorkLive));
        for (const run of stale) await this.cancelRun(run.id, ROUTINE_SUPERSEDED);
      }
      for (const run of endedWaits(this.runs, this.options)) { if (this.failFinalResult(run)) continue; Object.assign(run, { status: "completed", attention: undefined, finishedAt: now } satisfies Partial<RoutineRun>); clearFailureStreak(this.routines, run); this.clearedStreaks.delete(run.routineId); this.saveLater(); this.emitRun(run); }
      for (const run of unansweredRuns(this.runs, this.routines, now, this.options)) { this.failRun(Object.assign(run, UNANSWERED.codes), UNANSWERED.text); interruptRunTurns([run], this.options); }
      const holdOf = (routine: Routine, except?: string) => checkHold(holdingRuns(this.runs, now, this.options), routine, now, except);
      const heldForArgs = heldArgsRoutines(this.runs), dueRoutines = this.routines.filter((routine) => isDue(routine) && !heldForArgs.has(routine.id));
      const scheduledRuns: RoutineRun[] = [], countedSkips: RoutineRun[] = []; let lateStarts = 0;
      const allocations: ResultsThreadAllocation[] = [], checks: Array<{ id: string; hold?: CheckHold }> = [];
      openSaves();
      if (dueRoutines.length > 0) {
        this.commitMutation(() => {
          for (const routine of dueRoutines) {
            // A routine with checks never misses: however late, one check reads everything since the last.
            if (codeFirst(routine)) {
              if (!this.checking.has(routine.id) && !skipsLateScript(routine, now, routine.nextRunAt != null && this.passedAt >= routine.nextRunAt)) checks.push({ id: routine.id, hold: holdOf(routine) });
              if (routine.nextRunAt != null && routine.nextRunAt <= now) this.advancePastOccurrence(routine, now, routine.nextRunAt);
              delete routine.wakeAt;
              continue;
            }
            const first = scheduledRuns.length;
            const plan = planOccurrence(routine, now, this.options.home?.cloud === true, this.passedAt >= routine.nextRunAt!), scheduledFor = plan.scheduledFor, once = runsOnce(routine.schedule); let counted = false, lanes = 0; const capResets: number[] = [];
            for (const botId of routineBots(routine)) { const runs = this.runs.filter((run) => onLane(run, routine, botId)); if (this.ledger.decided(occurrenceRoutineId(routine, routine.id, botId), scheduledFor)) continue; lanes++;
              const blocker = once ? undefined : blockingRun(runs, routine.id), spaced = once ? null : runSpacing(routine, runs);
              const scheduledQueued = runs.some(run => run.routineId === routine.id && run.status === "queued" && (run.triggerSource ?? (run.manual ? "manual" : "schedule")) === "schedule");
              const capped = routine.target === "bot" && this.options.pausedText?.(botId) ? null : this.options.capSkip?.(botId, routine.id);
              const skipFor = capped ?? (blocker && !(routine.overlap === "queue" && !scheduledQueued) ? { behind: blocker.run.id, why: blocker.why, waitingSince: blocker.waitingSince }
                : spaced && spaced.until > now ? { behind: spaced.behind, why: spaced.why } : undefined);
              if (!skipFor) {
                if (plan.older) countedSkips.push(Object.assign(this.newRun(routine, plan.older.scheduledFor, false, allocations, undefined, botId), plan.older.fields));
                scheduledRuns.push(Object.assign(this.newRun(routine, scheduledFor, false, allocations, undefined, botId), plan.fields, plan.late ? staggered(now, lateStarts++) : {}));
              } else {
                const skip = recordSkip(runs, () => this.newRun(routine, plan.through, false, allocations, undefined, botId), skipFor, plan.through, now, plan.count > 1 ? { count: plan.count - 1, scheduledFor: plan.first } : undefined);
                (skip.tell ? scheduledRuns : countedSkips).push(skip.row);
                if (!capped) { if (!counted) { routine.skippedRuns = Math.min(Number.MAX_SAFE_INTEGER, (routine.skippedRuns ?? 0) + plan.count); routine.lastSkippedAt = plan.through; counted = true; } }
                else if (once) capResets.push(capped.resetsAt); // a once-only run every bot was capped for is not used up: it runs when the caps reset
              }
            } const at = once && capResets.length > 0 && capResets.length === lanes ? Math.max(...capResets) : null; if (at === null) this.advancePastOccurrence(routine, now, plan.through); else { if (routine.schedule.type === "once") routine.schedule = { type: "once", at }; routine.nextRunAt = at; }
            for (const run of scheduledRuns.slice(first)) if (run.status === "queued") run.routineRevision = routine.updatedAt;
          }
        }, () => this.discardResultsThreads(allocations));
      }
      // Publish only after the scheduler batch is durable: reporting may persist transcript cards.
      for (const routine of dueRoutines) this.emitRoutine(routine);
      for (const run of scheduledRuns) this.emitRun(run);
      // A counted skip the owner is not told about changes its row only: no card, no notice.
      for (const run of countedSkips) this.options.emit?.({ kind: "routine.run", run: cloneRun(run) });
      for (const run of scheduledRuns) {
        if (run.status === "missed") this.options.onRunFailed?.(cloneRun(run));
      }
      for (const { id, hold } of checks) this.runChecks(id, hold).catch((error) => console.error(`routines: the checks of ${id} failed`, error));

      // Oldest first, by id: a rollback across awaits can replace the run objects, and the array with them.
      let indexed: RoutineRun[] | null = null, byId = new Map<string, RoutineRun>();
      for (const id of this.runs.map((run) => run.id)) {
        if (this.closing || this.options.draining?.()) return; openSaves();
        if (indexed !== this.runs) [indexed, byId] = [this.runs, new Map(this.runs.map((run) => [run.id, run]))];
        const run = byId.get(id);
        if (!run || run.status !== "queued" || (run.retryAt ?? 0) > now || this.options.waits?.(run.routineId)) continue;
        const triggerSource = run.triggerSource ?? (run.manual ? "manual" : "schedule");
        const owner = this.routines.find(routine => routine.id === run.routineId);
        if (triggerSource !== "manual" && owner && this.resetWarning(owner.schedule)) continue;
        const definition = triggerSource === "schedule" ? owner : undefined;
        if (definition?.schedule.type === "interval") {
          const latest = latestIntervalOccurrence(definition.schedule, now);
          if (latest !== null && latest > run.scheduledFor) {
            // A stamp the app is shown is on disk when it is shown (reporting persists cards): these stamps save at once, not with the pass's waiting marks.
            run.scheduledFor = latest;
            this.save(); this.emitRun(run);
          }
          const requiresCurrentDayOccurrence =
            definition.schedule.weekdays !== undefined || definition.schedule.window !== undefined;
          const mayDispatch = intervalAllowsOccurrence(definition.schedule, now) &&
            (!requiresCurrentDayOccurrence || (latest !== null && isSameLocalDay(latest, now)));
          if (!mayDispatch) {
            if (waitsToWakeAgain(run)) this.failRun(run, wakeGiveUp(run, definition)); else if (nextOccurrence(definition.schedule, now) === null) {
              this.failRun(run, "The routine ended before this scheduled run could start", "missed");
            }
            continue;
          }
        }
        if (run.event && !run.checkKey && this.checking.has(run.routineId)) continue;
        const invalid = run.event && validateEventRun(run, owner);
        if (invalid) { this.failRun(run, invalid); continue; }
        const checked = !run.checkKey && (run.event || triggerSource !== "webhook") && owner && codeFirst(owner) ? owner : undefined, spentArgs = !checked && run.scriptArgsProvided === true && owner ? spentScriptArgs(run, owner) : null;
        if (checked) {
          if (run.event && !eventReady(run, checked, this.runs, this.checking, now)) continue;
          this.runChecks(checked.id, run.event ? undefined : holdOf(checked, run.id), run.id).catch((error) => console.error(`routines: the checks of ${checked.id} failed`, error));
          continue;
        } else if (spentArgs) { this.failRun(run, spentArgs); continue; }
        const held = this.laneBusy(run, owner), target = this.targetState(run), state = held || (target === "ready" && this.afterMessages(run)) ? "busy" : target;
        if (state === "busy") {
          this.behindBusy.add(run.id);
          if (run.deferredAt == null) {
            run.deferredAt = now;
            this.save(); this.emitRun(run);
          }
          if (run.deferredNoticeAt == null && !run.checkKey && now - run.deferredAt >= ROUTINE_DEFERRAL_NOTICE_MS) {
            run.deferredNoticeAt = now;
            this.save(); this.emitRun(run); this.options.onRunDeferred?.(cloneRun(run));
          }
          const busy = busyWait(run, this.clock, triggerSource === "schedule" && !held && run.checkKey === undefined, now);
          if (busy.missed) this.failRun(Object.assign(run, busy.missed.codes), busy.missed.text, "missed");
          else if (busy.changed) this.saveLater();
          continue;
        }
        if (state === "missing") { this.failRun(run, this.missingTargetMessage(run.target)); continue; }
        if (run.target !== "bot" && run.access === "read-and-draft") { this.failRun(run, "Read-and-draft requires a single bot."); continue; }
        const paused = run.target !== "bot" ? null : this.options.pausedText?.(run.botId, run);
        if (!this.ledger.ready(run)) continue; if (this.ledger.startedElsewhere(occurrenceRow(run))) { const line = codedLine("error", "routines.server.duplicate"); Object.assign(run, line.codes); void this.cancelRun(run.id, line.text); continue; }
        if (paused) { if (triggerSource !== "manual" && this.options.held?.(run.botId)) void this.cancelRun(run.id, paused); else this.failRun(run, paused); continue; } const startedBy = run.byPerson ? "manual" : triggerSource, capped = this.options.capText?.(run.botId, startedBy); if (capped) { if (startedBy === "manual") this.failRun(run, capped); else void this.cancelRun(run.id, capped); continue; } const gated = triggerSource === "manual" ? false : this.gate.hold(run); if (gated === true) { if (this.options.preparing && run.attention !== this.options.preparing) { run.attention = this.options.preparing; this.emitRun(run); } continue; } if (gated) { const again = wakeRetry(run, gated, definition, this.now()); if (again === true) { this.save(); this.emitRun(run); } else this.failRun(run, again); continue; }
        const startedAt = this.now();
        const suffix = ` · ${new Date(startedAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`;
        const title = `${run.routineName.slice(0, 80 - suffix.length).trimEnd()}${suffix}`;
        const joined = run.threadId || (run.target !== "bot" ? null : this.options.joinConversation?.(run)) || null;
        const task = joined
          ? { threadId: joined }
          : run.target !== "bot"
          ? run.groupId
            ? this.options.createGoalTask?.(run.groupId, title) ?? null
            : this.options.createTask(run.botId, title, run)
          : this.options.createTask(run.botId, title, run);
        if (!task) { this.failRun(run, run.target !== "bot" ? "Could not create a room task for this routine" : "Could not create a task for this run"); continue; }
        Object.assign(run, { threadId: task.threadId, startedAt, status: "running" } satisfies Partial<RoutineRun>); this.clock.from(run, "workedMs", startedAt); delete run.workedMs; this.clock.stop(run, "busyMs", true);
        try { this.save(); } catch (error) { Object.assign(run, { status: "queued", startedAt: undefined } satisfies Partial<RoutineRun>); throw error; }
        this.emitRun(run); if (run.target === "bot") this.options.messages?.runStarted(run.botId); closeSaves(); // the handoff yields: the start's write carried the pass's waiting marks, and later ones land at the pass's end
        try {
          const prompt = run.prompt ?? owner?.prompt;
          if (!prompt) {
            this.failThread(task.threadId, "The routine was deleted before it could start", { cause: "refused" });
            continue;
          }
          const triggerSource = run.triggerSource ?? (run.manual ? "manual" : "schedule");
          if (run.target !== "bot") {
            if (!this.options.startGoal) {
              this.failThread(task.threadId, "Room goal routines are unavailable");
              continue;
            }
            await this.options.startGoal(
              run.groupId,
              task.threadId,
              prompt,
              run.botId,
              run.id,
              (message) => this.failThread(task.threadId, message, { cause: "refused" }),
              run.target, owner?.mentions,
            );
          } else {
            await this.options.startTurn(
              run.botId,
              task.threadId,
              startPrompt(run, prompt, composeExecutionPrompt({ id: run.routineId, name: run.routineName, trigger: triggerSource, runOn: run.runOn ?? "maus" }, prompt, run.attachments, continuityCarry(run, this.routines, this.runs)), (first) => this.options.promptSaid?.(task.threadId, first) === true),
              run.runOn ?? "maus",
              triggerSource,
              (message) => this.failThread(task.threadId, message, { cause: "refused" }), run.id, run.backupRefusals,
            );
          }
        } catch (error) {
          this.failThread(task.threadId, error instanceof Error ? error.message : String(error), dispatchRefusal(error));
        }
      }
    } finally {
      closeSaves(); this.ticking = false; this.passedAt = this.now(); this.behindBusy.passEnds();
    }
  }

  /** Runs a routine's checks: what needs the AI becomes one run, or fills `manual`, the queued run the person started.
   * Nothing new leaves no run behind a scheduled check, and a quiet completed one behind a manual check. */
  private async runChecks(routineId: string, hold: CheckHold | undefined, manual?: string): Promise<void> {
    const routine = this.routines.find((candidate) => candidate.id === routineId), hook = this.options.checks;
    // One script run of a routine at a time, whoever started it.
    const key = routine?.script ? routineId : manual ?? routineId;
    if (this.closing || !hook || !routine || this.checking.has(key)) return;
    // A paused bot takes no new work, and a script acts as the bot.
    const eventRun = manual ? this.runs.find(run => run.id === manual && run.event) : undefined, argsRun = manual ? this.runs.find((run) => run.id === manual && run.scriptArgsProvided === true) : undefined;
    const paused = routine.script ? this.options.pausedText?.(routine.botId, eventRun) : null;
    if (paused) return this.settleUnrunScript(manual, { failed: paused }, routine);
    if (eventRun?.eventStarted) return; const spent = argsRun ? spentScriptArgs(argsRun, routine) : null; if (spent && argsRun) return this.failRun(argsRun, spent);
    const snapshot = cloneRoutine(routine), revision = routine.updatedAt, ran = scriptRanFor(routine);
    if (eventRun) startEvent(eventRun, routine, () => this.save()); if (argsRun) startScriptArgs(argsRun, () => this.save());
    this.checking.add(key); let result: RoutineCheckResult;
    try {
      if (snapshot.scriptRun?.result === "pending" && routine.scriptRun?.result === "unknown" && eventRun?.event?.type !== "workflow.timeout") this.emitRoutine(routine);
      result = await hook.check(snapshot, { manual: manual !== undefined, ...(eventRun?.event ? { event: eventRun.event } : {}), ...(hold ? { hold } : {}), ...(argsRun ? { argsOverride: { value: argsRun.scriptArgs! } } : {}) });
    } catch (error) {
      console.error(`routines: the checks of ${routineId} failed`, error);
      result = { trouble: routineLine("routines.server.checksFailed"), troubleCode: "routines.server.checksFailed" };
    } finally {
      this.checking.delete(key);
    }
    const current = this.routines.find((candidate) => candidate.id === routineId);
    const queued = manual === undefined ? undefined : this.runs.find((run) => run.id === manual && run.status === "queued");
    if (ran && (this.closing || !current || (manual !== undefined && !queued) || !scriptResultKept(ran, current, manual !== undefined))) {
      // The script has run, with its side effects: its result is dropped, and it never runs again for this tick.
      if (result.run) hook.release(result.run.key);
      return this.settleUnrunScript(this.closing ? undefined : queued?.id, { dropped: true });
    }
    if (this.closing || !current || !codeFirst(current) || (manual === undefined ? !current.enabled && !ran : !queued)) {
      if (result.run) hook.release(result.run.key);
      return;
    }
    if (!ran && current.updatedAt !== revision) {
      if (result.run) hook.release(result.run.key);
      return this.runChecks(routineId, hold, manual);
    }
    const allocations: ResultsThreadAllocation[] = [];
    const lost = scriptLostRun(current, result, manual === undefined);
    let run: RoutineRun | undefined, lostRun: RoutineRun | undefined;
    try {
      this.commitMutation(() => {
        if (queued?.event) queued.event = { ...queued.event, data: null }; if (queued) { clearScriptArgs(queued); queued.scriptResult = result.script?.result; }
        if (result.script?.resume && queued?.triggerSource === "webhook") result.script.resume.external = true;
        applyCheckResult(current, result, this.now()); if (checkFoundNothing(result, hold)) { current.quietAt = this.now(); delete current.failedInRow; }
        if (lost) lostRun = this.newRun(current, this.now(), false, allocations);
        if (result.run) {
          run = queued ?? this.newRun(current, this.now(), false, allocations);
          if (queued) Object.assign(run, routineRunDefinition(current), {
            timeoutMinutes: current.timeoutMinutes,
            resultsThreadId: resolveRoutineResultsThread(current, this.options.resolveResultsThread, allocations, this.now(), run.sourceThreadId),
          });
          if (run.timeoutMinutes === undefined) delete run.timeoutMinutes;
          if (!run.manual) current.checkRunTimes = recordCheckRun(current, this.now(), this.runs);
          Object.assign(run, { prompt: result.run.prompt, checkKey: result.run.key });
        } else if (queued && !result.trouble) {
          Object.assign(queued, { status: "completed", ...(result.quiet ?? nothingNewLine(current, result.read, hold !== undefined)), report: { state: "quiet" }, finishedAt: this.now() } satisfies Partial<RoutineRun>);
        }
      }, () => this.discardResultsThreads(allocations));
    } catch (error) {
      if (result.run) hook.release(result.run.key);
      if (eventRun) this.failRun(eventRun, "Event result could not be saved; side effects may have happened. Inspect before sending a new event id.");
      return console.error(`routines: could not save the checks of ${routineId}`, error);
    }
    this.emitRoutine(current);
    if (queued && !result.run && result.trouble) this.failRun(queued, result.trouble);
    else if (run ?? queued) this.emitRun((run ?? queued)!);
    if (lostRun && lost) this.failRun(lostRun, lost.line, lost.status);
    if (run || eventRun) queueMicrotask(() => this.tickInBackground());
  }
  /** A script that did not run for a paused bot, or whose result was dropped: the Run now row it was for ends. */
  private settleUnrunScript(manual: string | undefined, why: { failed: string } | { dropped: true }, routine?: Routine): void {
    // A script's last tick due while its bot is paused (one-time, or an interval's end) leaves the row a plain routine's does.
    if (manual === undefined && routine && "failed" in why && lastTick(routine)) {
      const allocations: ResultsThreadAllocation[] = [];
      let lost: RoutineRun | undefined;
      this.commitMutation(() => { lost = this.newRun(routine, this.now(), false, allocations); }, () => this.discardResultsThreads(allocations));
      if (lost) return this.options.held?.(routine.botId) ? void this.cancelRun(lost.id, why.failed) : this.failRun(lost, why.failed);
    }
    const queued = manual === undefined ? undefined : this.runs.find((run) => run.id === manual && run.status === "queued");
    if (!queued) return;
    if ("failed" in why) return this.failRun(queued, why.failed);
    const line = { output: routineLine("routines.server.scriptDropped"), outputCode: "routines.server.scriptDropped" as const };
    Object.assign(queued, { status: "completed", ...line, report: { state: "quiet" }, finishedAt: this.now() } satisfies Partial<RoutineRun>); clearScriptArgs(queued);
    this.saveLater();
    this.emitRun(queued);
  }

  /** `speakerId`: the bot whose turn it is, in a room. */
  handleRuntimeEvent(event: RuntimeEvent, speakerId?: string): RoutineRun | null {
    const run = this.runs.find((r) => r.threadId === event.threadId && ["running", "waiting"].includes(r.status));
    if (event.type === "turn.completed") this.slowStops.confirmed(event.threadId); this.watch.seen(event.threadId);
    if (!run || (run.target === "bot" && run.status === "waiting" && !run.asked && this.options.routineTurn?.(event.threadId) === false)) return null; if ((event.type === "request.opened" || event.type === "request.resolved") && event.blocking === false) return cloneRun(run); // the run works on
    if (event.type === "turn.started" || event.type === "turn.completed") settleAsk(run, undefined, this.now());
    if (run.target !== "bot" && event.type === "turn.completed") { this.roomFailures.turnEnded(run, event, this.failureFacts.get(run.id), speakerId ?? run.botId); if (event.ok) this.forgetNotices(speakerId ?? run.botId); else this.failureFacts.delete(run.id); }
    if (run.target === "room-message" && event.type === "turn.completed") {
      if (event.cost != null) run.cost = (run.cost ?? 0) + event.cost;
      if (event.denials?.length) run.denials = [...new Set([...(run.denials ?? []), ...event.denials])];
      const open = openWork(run.threadId, this.options); if (waitsOnOpenWork(run)) { if (open) this.wait(run, open); else if (run.error) return this.settleRoomFailure(run); else { Object.assign(run, { status: "completed", attention: undefined, finishedAt: this.now() } satisfies Partial<RoutineRun>); clearFailureStreak(this.routines, run); this.clearedStreaks.delete(run.routineId); } }
      this.saveLater(); this.emitRun(run); return cloneRun(run);
    }
    // A room goal's orchestrator owns its result (finishGoalRun); a member's completion is intermediate.
    if (roomGoalAwaitsPerson(run)) return null;
    if (run.target === "room-goal" && (event.type === "turn.completed" ||
        (event.type === "item.completed" && event.itemType === "assistant_text"))) return null;
    if (event.type === "turn.started") {
      this.clock.work(run, this.now());
    } else if (event.type === "request.opened") {
      this.wait(run, waitingFor(openAsk(run, event, this.now())));
    } else if (event.type === "request.resolved") {
      const unanswered = settleAsk(run, event, this.now());
      if (unanswered) {
        void this.stopRun(run, unanswered, "stopped");
        return cloneRun(run);
      }
      if (run.asked) this.wait(run, waitingFor(run.asked));
      else this.clock.work(run, this.now());
    } else if (event.type === "item.completed" && event.itemType === "assistant_text") {
      run.output = keptRunOutput(run.output, redactSecretsInText(event.text, run.botId).trim(), 2_000);
    } else if (event.type === "runtime.error") {
      Object.assign(run, runLineFields("error", event.message, event.text, run.botId));
      this.failureFacts.set(run.id, engineFacts(event));
    } else if (event.type === "turn.completed") {
      if (this.closing && (!event.ok || event.stopReason === "cancelled" || event.stopReason === "interrupted")) return null;
      if (event.cost != null) run.cost = (run.cost ?? 0) + event.cost;
      if (event.denials?.length) run.denials = [...new Set([...(run.denials ?? []), ...event.denials])]; run.resultTurnId = event.turnId;
      const facts = { ...this.failureFacts.get(run.id), stopReason: event.stopReason };
      // A reply delivered beside a refusal (a safety-floor block, or the person's no on a card) completes the run, partly done with the step kept in its error line; any other failure still fails it.
      const delivered = !event.ok && event.stopReason === "tool_error" && facts.partial === true && facts.refusedAfterReply === true && Boolean(run.output);
      if (!event.ok && !delivered) { this.settleFailure(run, routineFailure(run.error, event.stopReason), facts); return cloneRun(run); }
      this.failureFacts.delete(run.id); delete run.backupRefusals;
      const open = openWork(event.threadId, this.options);
      if (!open && this.failFinalResult(run, event.turnId)) { queueMicrotask(() => this.tickInBackground()); return cloneRun(run); }
      if (open) this.wait(run, open);
      else { Object.assign(run, { status: "completed", attention: undefined, finishedAt: this.now() } satisfies Partial<RoutineRun>, delivered ? { partial: true } : {}); clearFailureStreak(this.routines, run, this.clearedStreaks); }
      this.forgetNotices(run.botId); if (!delivered) run.error = undefined;
    } else {
      return null;
    }
    if (event.type === "turn.completed") this.saveLater(); else this.progress.soon();
    this.emitRun(run);
    if (event.type === "turn.completed") queueMicrotask(() => this.tickInBackground());
    return cloneRun(run);
  }

  /** A completed run whose answer its consumer could not use: it fails like any run, so its items go back. */
  rejectResult(id: string, why: string): void {
    const run = this.runs.find((candidate) => candidate.id === id && candidate.status === "completed");
    if (run) { restoreRejectedStreak(this.routines, run, this.clearedStreaks); this.failRun(run, why); }
  }

  failThread(threadId: string, message: string, facts: RoutineFailureFacts = {}) {
    const run = this.runs.find((r) => r.threadId === threadId && ["running", "waiting"].includes(r.status));
    if (run) this.settleFailure(run, message, run.target === "bot" ? facts : this.roomFailures.judged(run, { failure: message, facts }));
  }

  private settleFailure(run: RoutineRun, failure: string, facts: RoutineFailureFacts) {
    this.failureFacts.delete(run.id);
    if (this.closing) return;
    const held = facts.limit !== undefined || facts.limitResetsAt !== undefined ? facts.limit ?? "engine" : facts.stopReason === "auth_required" ? "signed-out" : undefined;
    const refusals = run.backupRefusals?.slice() ?? [];
    const backup = run.target === "bot" && held ? this.options.limitBackup?.(run.botId, held, run.threadId, refusals, facts.limitModels) : false;
    const recovery = recoverRun(run, failure, { ...facts, backupReady: Boolean(backup), backupAttempt: backup && typeof backup === "object" ? backup : undefined, refusals, nextScheduled: nextScheduledRun(run, this.routines) }, this.now(), this.ownerNotices);
    if (!recovery.queued) this.failRun(Object.assign(run, { partial: (facts.partial && Boolean(run.output)) || undefined }), recovery.error, "failed", recovery.alert);
    else { if (refusals.length) run.backupRefusals = refusals;
      this.saveLater(); this.emitRun(run);
      if (recovery.alert) this.options.onRunDeferred?.(cloneRun(run), recovery.alert);
    }
    queueMicrotask(() => this.tickInBackground());
  }

  finishGoalRun(runId: string, status: GroupGoalRunStatus, detail: string): RoutineRun | null {
    const run = this.runs.find((candidate) => candidate.id === runId && candidate.target === "room-goal" && ["running", "waiting"].includes(candidate.status));
    if (status === "working") return null;
    const turnFailure = run && this.roomFailures.answersFor(run); this.roomFailures.forget(runId); if (!run) return null;
    const safeDetail = redactSecretsInText(detail, run.botId).trim();
    run.goalStatus = status;
    if (status === "failed" && turnFailure?.facts.awaitsOwner) {
      this.settleFailure(run, turnFailure.failure, turnFailure.facts);
    } else if (status === "failed" || status === "blocked" || status === "limit-reached") {
      this.failRun(run, safeDetail || (status === "limit-reached" ? "The room goal reached its turn limit" : "The room goal is blocked"));
    } else if (status === "needs-input" || status === "paused") {
      this.wait(run, safeDetail.slice(0, 500) || (status === "paused" ? "The room goal is paused" : "The team needs your input"));
      run.error = undefined;
      this.saveLater();
      this.emitRun(run);
    } else {
      run.status = status === "stopped" ? "cancelled" : "completed";
      run.attention = undefined;
      run.finishedAt = this.now();
      run.error = undefined;
      if (status !== "stopped") { run.output = safeDetail.slice(0, 2_000) || undefined; clearFailureStreak(this.routines, run); this.clearedStreaks.delete(run.routineId); }
      this.saveLater();
      this.emitRun(run);
    }
    queueMicrotask(() => this.tickInBackground());
    return cloneRun(run);
  }

  finishRoomMessageRun(runId: string, cancelled = false, failure?: string, failedBotId?: string): RoutineRun | null {
    const run = this.runs.find((candidate) => candidate.id === runId && candidate.target === "room-message" && ["running", "waiting"].includes(candidate.status)); if (!run || cancelled) this.roomFailures.forget(runId); if (!run) return null; const open = openWork(run.threadId, this.options); if (failure) { Object.assign(run, runLineFields("error", failure, undefined, run.botId)); this.roomFailures.failed(runId, { failure, facts: { botId: failedBotId } }); }
    if (cancelled) Object.assign(run, { status: "cancelled", attention: undefined, finishedAt: this.now(), error: "The scheduled room message was stopped" } satisfies Partial<RoutineRun>); else if (run.error) return this.settleRoomFailure(run); else if (open) this.wait(run, open); else { Object.assign(run, { status: "completed", attention: undefined, finishedAt: this.now() } satisfies Partial<RoutineRun>); clearFailureStreak(this.routines, run); this.clearedStreaks.delete(run.routineId); }
    this.saveLater(); this.emitRun(run); queueMicrotask(() => this.tickInBackground()); return cloneRun(run);
  }
  private settleRoomFailure(run: RoutineRun): RoutineRun { const { failure, facts } = this.roomFailures.answersFor(run) ?? { failure: run.error!, facts: { ...this.failureFacts.get(run.id) } }; this.roomFailures.forget(run.id); this.settleFailure(run, failure, facts); return cloneRun(run); }
  private failFinalResult(run: RoutineRun, turnId?: string): boolean { const problem = run.threadId && this.options.finalFailure?.(run.threadId, run, turnId); if (!problem) return false;
    const said = typeof problem === "string" ? { text: problem } : problem; if ("status" in said) run.businessResult = said.status;
    this.failRun(Object.assign(run, { partial: (said.partial !== false && Boolean(run.output)) || undefined }, said.lendingRefused ? { lendingRefused: true as const } : {}), said.text); return true;
  } private forgetNotices(botId: string) { this.ownerNotices = this.ownerNotices.filter((notice) => notice.botId !== botId); }
  private wait(run: RoutineRun, attention: string | undefined) {
    this.clock.rest(run, this.now()); beginWait(run, attention, this.now());
  }

  private async stopRun(run: RoutineRun, detail: string, status: "stopped" | "limit-reached") {
    if (run.target === "room-goal") run.goalStatus = status;
    this.failRun(Object.assign(run, { partial: Boolean(run.output) || undefined }), detail);
    if (!run.threadId) return;
    if (run.target !== "bot") await this.options.interruptGoal?.(run.groupId, run.threadId, { status, detail }).catch(() => {});
    else await this.options.interruptTurn?.(run.botId, run.threadId).catch(() => {});
  }

  private failRun(run: RoutineRun, message: string, status: "failed" | "missed" = "failed", alert?: RoutineAlert | null) {
    Object.assign(run, { status, attention: undefined, error: redactSecretsInText(message, run.botId).slice(0, 500), finishedAt: this.now() } satisfies Partial<RoutineRun>); clearScriptArgs(run); this.clearedStreaks.delete(run.routineId);
    const routine = this.routines.find((candidate) => candidate.id === run.routineId), paused = status === "failed" && routine ? pauseForFailures(routine, this.runs, run, this.now()) : undefined, spaced = paused?.alert ?? (status === "failed" ? noStartAlert(routine, this.runs, run) ?? failureSpacingAlert(routine, this.runs, run) : undefined);
    this.saveLater(); this.emitRun(run); if (paused && routine) { for (const stopped of paused.cancelled) this.emitRun(stopped); interruptRunTurns(paused.waited, this.options); this.emitRoutine(routine); }
    const repeat = !run.lendingRefused && (failsLikeLastOutcome(this.runs, run) || (run.checkKey !== undefined && outcomesNewestFirst(this.runs, run.routineId, run.id)[0]?.status === "failed"));
    this.options.onRunFailed?.(cloneRun(run), spaced ?? (alert === undefined && repeat ? null : alert));
  }

  private advancePastOccurrence(routine: Routine, now: number, occurrence: number) {
    if (routine.schedule.type === "limit_reset" && routine.schedule.repeat === "every_reset") routine.schedule = this.timedSchedule(routine.schedule, routine.id, occurrence);
    routine.nextRunAt = runsOnce(routine.schedule) ? null : nextOccurrence(routine.schedule, Math.max(now, occurrence));
    if (routine.nextRunAt === null && (runsOnce(routine.schedule) || routine.schedule.type === "interval")) {
      routine.enabled = false;
      routine.updatedAt = Math.max(now, routine.updatedAt + 1);
    }
  }

  private targetMissing(target: Pick<RoutineRun, "target" | "groupId" | "botId">): boolean {
    return target.target === "bot" && this.options.botPresent ? !this.options.botPresent(target.botId) : this.targetState(target) === "missing";
  }
  private mayStart(run: RoutineRun): boolean { return run.status === "queued" && this.targetState(run) !== "busy" && !this.laneBusy(run); } private afterMessages(run: RoutineRun): boolean { return run.target === "bot" && this.options.messages?.goesBefore(run.botId, this.now() - (run.deferredAt ?? this.now())) === true; } private laneBusy(run: RoutineRun, owner = this.routines.find((routine) => routine.id === run.routineId)): boolean { return laneBusy(run, owner, this.runs, this.options.turnLive, (threadId) => this.slowStops.holds(threadId)); }
  private targetState(target: Pick<RoutineRun, "target" | "groupId" | "botId">): "ready" | "busy" | "missing" {
    if (target.target !== "bot") return this.options.goalState?.(target.groupId, target.botId, target.target) ?? "missing"; return this.options.botState(target.botId);
  }
  private missingTargetMessage(target: RoutineTarget): string { return target === "room-goal" ? "The assigned room or coordinator no longer exists" : target === "room-message" ? "The assigned room or responder no longer exists" : "The assigned bot no longer exists";
  }

  private newRun(routine: Routine, scheduledFor: number, manual: boolean, allocations: ResultsThreadAllocation[], sourceThreadId = routine.sourceThreadId, botId = routine.botId): RoutineRun {
    const run = allocateRun(routine, scheduledFor, manual, allocations, sourceThreadId, botId, this.options.resolveResultsThread, this.now());
    this.runs.push(run);
    return run;
  }

  private discardResultsThreads(allocations: ResultsThreadAllocation[]) {
    for (const { botId, threadId } of allocations) {
      try {
        this.options.discardResultsThread?.(botId, threadId);
      } catch (error) {
        console.error("routine: could not discard uncommitted results thread", error);
      }
    }
  }

  private emitRoutine(routine: Routine) {
    this.timer?.poke(); this.options.emit?.({ kind: "routine", routine: this.routineWithHealth(routine) });
  }

  private emitRun(run: RoutineRun) {
    this.timer?.poke(); this.options.emit?.({ kind: "routine.run", run: cloneRun(run) });
    this.notifyRunChanged(run);
    if (!["queued", "running", "waiting"].includes(run.status)) { delete run.backupRefusals; if (run.checkKey) this.options.checks?.settled(cloneRun(run)); }
    if (run.status === "completed" || run.status === "failed") {
      const routine = this.routines.find(candidate => candidate.id === run.routineId);
      if (routine) this.emitRoutine(routine);
    }
  }

  private notifyRunChanged(run: RoutineRun) {
    try {
      this.options.onRunChanged?.(cloneRun(run));
    } catch (error) {
      console.error("routine: source-thread lifecycle update failed", error);
    }
  }

  private matchingRoutineRequestReceipt(request: RoutineRequestCommit): RoutineRequestReceipt | null { return matchingRequestReceipt(this.routineRequestReceipts, request); }
  private rememberRoutineRequest(request: RoutineRequestCommit, resultId: string, appliedAt: number) { rememberRequest(this.routineRequestReceipts, request, resultId, appliedAt); }

  /** The row of a run whose stop did not finish in time says so, until the stop is confirmed. */
  private stopChanged(threadId: string, state: StopState) {
    const run = this.runs.findLast((candidate) => candidate.threadId === threadId);
    if (run && markStop(run, state)) { this.saveLater(); this.timer?.poke(); this.options.emit?.({ kind: "routine.run", run: cloneRun(run) }); }
  }

  private assertWritable(): void {
    if (this.unreadable) throw Object.assign(new Error("Saved routines could not be read. Repair routines.json before changing them."), { status: 503 });
  }

  /** Rolls memory back when the write fails, so a retry never mistakes an uncommitted action for a durable one. */
  private commitMutation(mutate: () => void, rollback?: () => void): void {
    const before = {
      routines: this.routines.map(cloneRoutine),
      runs: this.runs.map(heldRun),
      receipts: this.routineRequestReceipts.map((receipt) => ({ ...receipt })),
    };
    try {
      mutate();
      this.save();
    } catch (error) {
      this.routines = before.routines;
      this.runs = before.runs;
      this.routineRequestReceipts = before.receipts;
      try { rollback?.(); }
      catch (cleanupError) { console.error("routine: could not discard uncommitted results thread", cleanupError); }
      throw error;
    }
  }

  /** Lands at the end of the running save batch (server/save-batch.ts); what a caller rolls back on failure uses save. */ private saveLater() { saveSoon(this, () => this.save()); }
  private save() {
    if (this.unreadable) { this.progress.written(); return; }
    evictRuns(this.runs, MAX_RUNS); const recordOccurrences = this.ledger.observe(this.routines, this.runs.map(occurrenceRow));
    mkdirSync(dirname(this.file), { recursive: true });
    this.disk.write({
      version: 1,
      ...(this.frozenPending ? {} : { frozenResultsCleared: true }),
      routines: [...this.routines, ...this.unloadedRoutines],
      runs: this.runs,
      routineRequestReceipts: this.routineRequestReceipts,
      webhookRunReceipts: this.webhookRunReceipts,
      ...(this.startupLaunchId === undefined ? {} : { startupLaunchId: this.startupLaunchId }), ...(this.noStartOffsChecked ? { noStartOffsChecked: true } : {}), ...(this.oneConversationDefaulted ? { oneConversationDefaulted: true } : {}),
      ...(this.ownerNotices.length ? { ownerNotices: this.ownerNotices } : {}),
      ...(this.holds.length ? { holds: this.holds } : {}),
    } satisfies RoutineFile);
    this.progress.written(); recordOccurrences();
  }
}
