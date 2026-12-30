import type { RuntimeEvent } from "../shared/runtime-events.ts";
import { routineFailure } from "./routine-execution.ts";
import { runLineFields } from "./routine-lines.ts";
import { classifyRoutineFailure, type RoutineFailureFacts } from "./routine-recovery.ts";
import type { RoutineRun } from "./routines.ts";

/** One bot's failed turn in a room run; `facts.botId` is that bot. */
interface RoomTurnFailure { failure: string; facts: RoutineFailureFacts }

const ownerFixes = ({ failure, facts }: RoomTurnFailure): boolean => classifyRoutineFailure(failure, facts).kind === "owner";

/** Which failure an unfinished room run answers for: its first, except that one the owner cannot fix outranks one they
 * can, since the run would keep failing whatever they fix. */
export class RoomRunFailures {
  private readonly counted = new Map<string, RoomTurnFailure>();
  private readonly spentGoals = new Set<string>();

  turnEnded(run: RoutineRun, event: RuntimeEvent & { type: "turn.completed" }, facts: RoutineFailureFacts | undefined, botId: string): void {
    if (!event.ok) {
      const failure = routineFailure(facts && run.error, event.stopReason);
      this.failed(run.id, { failure, facts: { ...facts, stopReason: event.stopReason, botId } });
      if (run.target === "room-message") Object.assign(run, runLineFields("error", failure, undefined, run.botId));
    } else if (run.target === "room-goal") {
      this.counted.delete(run.id);
      this.spentGoals.add(run.id);
    }
  }

  failed(runId: string, next: RoomTurnFailure): void {
    const before = this.counted.get(runId);
    if (!before || (ownerFixes(before) && !ownerFixes(next))) this.counted.set(runId, next);
  }

  /** Only the owner can let this run through. Never so for a goal that already had a turn answered: that turn was paid for
   * and led to nothing, so the goal is spaced out as any failing routine is. */
  awaitsOwner(runId: string): boolean {
    const failure = this.counted.get(runId);
    return failure !== undefined && !this.spentGoals.has(runId) && ownerFixes(failure);
  }

  take(runId: string): RoomTurnFailure | undefined {
    const failure = this.counted.get(runId);
    this.counted.delete(runId);
    this.spentGoals.delete(runId);
    return failure;
  }
}
