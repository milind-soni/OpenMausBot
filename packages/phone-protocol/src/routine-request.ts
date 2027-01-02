/**
 * Durable payload carried by a chat routine confirmation card. Tool input
 * arrives normalized (milliseconds, numeric weekdays, credential-scrubbed
 * text), so a confirmation survives a restart without asking the model again.
 */

import type { LimitResetRepeat } from "./limit-reset.ts";
import type { RoutineCronSchedule } from "./routine-schedule.ts";
import type { RoutineScript } from "./routines.ts";

export type RoutineRequestRunOn = "maus" | "cloud";

export interface RoutineRequestIntervalWindow {
  start: string;
  end: string;
}

export type RoutineRequestSchedule =
  | { type: "event" }
  | { type: "once"; at: number }
  /** The time is the engine's, derived when the routine is saved. */
  | { type: "limit_reset"; engine: string; repeat: LimitResetRepeat }
  | { type: "daily"; time: string; weekdays: number[] }
  | RoutineCronSchedule
  | {
    type: "interval";
    everyMinutes: number;
    anchorAt?: number;
    /** Local weekdays (Sunday = 0). Missing means every day. */
    weekdays?: number[];
    /** Local wall-clock window. Missing means all day. */
    window?: RoutineRequestIntervalWindow;
    /** Inclusive epoch-millisecond cutoff. Missing means never. */
    endsAt?: number;
  };

export type RoutineRequestScheduleChanges =
  | Exclude<RoutineRequestSchedule, { type: "interval" }>
  | {
    type: "interval";
    everyMinutes: number;
    anchorAt?: number;
    /** `null` explicitly restores the every-day default. */
    weekdays?: number[] | null;
    /** `null` explicitly restores the all-day default. */
    window?: RoutineRequestIntervalWindow | null;
    /** `null` explicitly removes an existing end date. */
    endsAt?: number | null;
  };

export interface RoutineRequestDefinition {
  name: string;
  instructions: string;
  schedule: RoutineRequestSchedule;
  runOn: RoutineRequestRunOn;
  /** Calendar/display length only: it does not stop an active run. */
  durationMinutes: number;
  /** Optional limit on a run, 5 to 1,440 minutes. Missing means the default limit on its work (ROUTINE_RUN_LIMIT_MINUTES). */
  timeoutMinutes?: number;
  maxAiRunsPerDay?: number;
  /** Carry the previous run's report into the next run. */
  continuity?: boolean;
  /** Skip by default, or keep at most one scheduled run waiting. */
  overlap?: "skip" | "queue";
  /** Also run once each time OpenMausBot starts. Repeating routines only. */
  runOnStartup?: boolean;
  /** Each run continues the conversation the run before worked in. */
  sameConversation?: boolean;
  /** Runs on each tick with no AI; only its `send` starts a run. Shown whole on the card the person approves. */
  script?: RoutineScript;
}

export type RoutineRequestChanges =
  & Omit<Partial<RoutineRequestDefinition>, "schedule" | "timeoutMinutes" | "maxAiRunsPerDay" | "script">
  & {
    schedule?: RoutineRequestScheduleChanges;
    /** `null` removes an existing safety cap. */
    timeoutMinutes?: number | null;
    maxAiRunsPerDay?: number | null;
    /** `null` removes the script. */
    script?: RoutineScript | null;
  };

/** Another bot in the proposer's section that this proposal targets: a
 * routine scheduled for it, or one of its routines being changed. Captured
 * (id + display name) when the card is created so the card stays meaningful
 * if the bot is later renamed; authority over the card remains with the
 * proposing conversation. */
export interface RoutineRequestTargetBot {
  botId: string;
  name: string;
}

export type RoutineRequestOperation =
  | { action: "create"; routine: RoutineRequestDefinition; botIds?: string[]; forBot?: RoutineRequestTargetBot }
  | { action: "update"; routineId: string; expectedUpdatedAt: number; changes: RoutineRequestChanges; botIds?: string[]; forBot?: RoutineRequestTargetBot }
  | { action: "pause"; routineId: string; expectedUpdatedAt: number; forBot?: RoutineRequestTargetBot }
  | { action: "resume"; routineId: string; expectedUpdatedAt: number; forBot?: RoutineRequestTargetBot }
  | { action: "run_now"; routineId: string; expectedUpdatedAt: number; forBot?: RoutineRequestTargetBot }
  | { action: "delete"; routineId: string; expectedUpdatedAt: number; forBot?: RoutineRequestTargetBot };

/** A routine as it stood before a change applied without a person, so Undo
 * can put it back. Room goals keep their room; attachments are not kept, so
 * a routine that has any is not offered an Undo for its update or delete. */
export interface RoutineRequestSnapshot extends RoutineRequestDefinition {
  enabled: boolean;
  /** The person's own push line. A bot never sets it; kept so that undoing a delete brings it back. */
  pushLine?: string;
  target?: "room-goal";
  groupId?: string;
  resultsThreadId?: string;
}

/** Written on a card whose change applied without a person (the bot's own
 * routine, or Full access): what the one-line receipt shows, and what its
 * Undo needs. */
export interface RoutineRequestUndo {
  /** The routine's name and schedule as the change left them. */
  name: string;
  schedule?: RoutineRequestSchedule;
  /** The routine's revision right after the change; Undo refuses once it moved. */
  appliedUpdatedAt?: number;
  /** The routine before an update or a delete. */
  before?: RoutineRequestSnapshot;
  /** On a Cloud home: the routine was the owner's before the change. */
  ownersBefore?: boolean;
  /** Group membership stays in the server receipt. */
  groupBefore?: true;
}

export interface RoutineRequestCardData {
  version: 1;
  /** Also used as the scheduler's idempotency key after confirmation. */
  requestId: string;
  /** Authority is fixed when the card is created; an agent cannot redirect it later. */
  botId: string;
  threadId: string;
  createdAt: number;
  operation: RoutineRequestOperation;
  /** Written after a successful confirmation. */
  appliedAt?: number;
  resultId?: string;
  undo?: RoutineRequestUndo;
}

/** A routine card that waits on the person: a bot's new routine script, or new code for one, runs its tools with
 * nobody watching, so it applies only once they confirm it. Every other routine change applies on its own, and a
 * routine card nobody answered is from before that and has expired. */
export function awaitsScriptApproval(request: Pick<RoutineRequestCardData, "operation"> | undefined): boolean {
  const operation = request?.operation;
  if (operation?.action === "create") return Boolean(operation.routine?.script);
  return operation?.action === "update" && Boolean(operation.changes?.script);
}
