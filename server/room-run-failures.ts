import type { RuntimeEvent } from "../shared/runtime-events.ts";
import { routineFailure } from "./routine-execution.ts";
import { runLineFields } from "./routine-lines.ts";
import { classifyRoutineFailure, type RoutineFailureFacts } from "./routine-recovery.ts";
import type { RoutineRun } from "./routines.ts";

/** One bot's failed turn in a room run; `facts.botId` is that bot. */
interface RoomTurnFailure { failure: string; facts: RoutineFailureFacts }

/** What a room run needs to know of the bots in it. */
export interface RoomRunBots {
  name(botId: string): string | undefined;
  /** A limit or a sign-out holds the bot's own AI, and a backup the person chose takes its next turn in this room. */
  backupReady(botId: string, threadId: string): boolean;
}

/** The limit or sign-out that refused a turn at its start. */
export interface HeldAi { scope: "engine" | "model" | "credits" | "signed-out"; resetsAt?: number }

/** The refusal's own words ("Claude is signed out.") name no cause a run's failure is judged by. */
export const heldFacts = (held?: HeldAi): RoutineFailureFacts =>
  !held ? {} : held.scope === "signed-out" ? { stopReason: "auth_required" } : { limit: held.scope, limitResetsAt: held.resetsAt };

/** The run answers for its first failure of the highest rank: one the owner cannot fix would fail it whatever they fix,
 * and one a backup takes over from needs nobody. */
const RANK = { takenOver: 0, owner: 1, other: 2 } as const;

/** The failed turns of unfinished room runs, and which of them a run answers for. */
export class RoomRunFailures {
  private readonly failures = new Map<string, RoomTurnFailure[]>();
  private readonly spentGoals = new Set<string>();
  private readonly bots: () => RoomRunBots | undefined;

  constructor(bots: () => RoomRunBots | undefined) {
    this.bots = bots;
  }

  turnEnded(run: RoutineRun, event: RuntimeEvent & { type: "turn.completed" }, facts: RoutineFailureFacts | undefined, botId: string): void {
    if (!event.ok) {
      const failure = routineFailure(facts && run.error, event.stopReason);
      this.failed(run.id, { failure, facts: { ...facts, stopReason: event.stopReason, botId } });
      if (run.target === "room-message") Object.assign(run, runLineFields("error", failure, undefined, run.botId));
    } else if (run.target === "room-goal") {
      this.failures.delete(run.id);
      this.spentGoals.add(run.id);
    }
  }

  failed(runId: string, failure: RoomTurnFailure): void {
    this.failures.set(runId, [...(this.failures.get(runId) ?? []), failure]);
  }

  private rank(run: RoutineRun, { failure, facts }: RoomTurnFailure): number {
    if (classifyRoutineFailure(failure, facts).kind !== "owner") return RANK.other;
    // A goal in the bot's own chat never moves to a backup.
    return run.groupId && run.threadId && facts.botId && this.bots()?.backupReady(facts.botId, run.threadId) ? RANK.takenOver : RANK.owner;
  }

  /** A failure's facts with whether only the owner can let this run through. Never so for a goal that already had a turn
   * answered: that turn was paid for and led to nothing, so the goal is spaced out as any failing routine is. */
  judged(run: RoutineRun, failed: RoomTurnFailure): RoutineFailureFacts {
    return { ...failed.facts, awaitsOwner: !this.spentGoals.has(run.id) && this.rank(run, failed) === RANK.owner, botName: this.bots()?.name(failed.facts.botId ?? run.botId) };
  }

  answersFor(run: RoutineRun): RoomTurnFailure | undefined {
    const answer = this.failures.get(run.id)?.map((failed) => ({ failed, rank: this.rank(run, failed) }))
      .reduce((first, next) => next.rank > first.rank ? next : first).failed;
    return answer && { failure: answer.failure, facts: this.judged(run, answer) };
  }

  /** A second start would be refused the same way. */
  awaitsOwner(run: RoutineRun | undefined): boolean {
    return run !== undefined && (run.ownerCause !== undefined || this.answersFor(run)?.facts.awaitsOwner === true);
  }

  forget(runId: string): void {
    this.failures.delete(runId);
    this.spentGoals.delete(runId);
  }
}
