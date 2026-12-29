// An unattended run (a routine, an automation, a webhook) has nobody watching a computer that is awake but silent. Before
// such a run starts, its cloud computer is woken and has to answer; while it does not, the recovery in boat-recovery.ts
// waits for a disk restore and restarts it once, and the run either starts or ends with the reason. A run whose computer
// ended well but whose last computer call got no answer is left as done, with a note: starting it again could repeat
// what it already did (a message sent, a pull request opened). Only a run nobody started by hand is held.
//
// Waking costs computer time, and many routines never touch the bot's cloud computer, so only a routine whose earlier
// run used the computer is woken for. Which routines those are is remembered across restarts where `remember` is given.
import { RUN_COMPUTER_LINES, runWakeLimitedLine, type CloudComputerRecoveryState } from "../../shared/cloud-computer-recovery.ts";
import { cloudLimitFromBody, cloudLimitSentence } from "../../shared/place-view.ts";
import { READY } from "../boat-constants.ts";
import type { BoatAnswer } from "../boat-ready.ts";
import type { RecoveryVerdict } from "../boat-recovery.ts";
import type { WakeResult } from "./cloud-computer-lifecycle.ts";

/** The longest a run waits for its computer before it starts: one minute to notice the silence, up to ten for a disk
 * restore the provider reports, then one restart (stop, wake, and the wait for an answer) with room to spare. */
export const RUN_COMPUTER_WAIT_MS = 20 * 60_000;
const WAKE_BUDGET_MS = 150_000;
const MAX_ROUTINES = 500;
const ENDED = new Set<CloudComputerRecoveryState>(["needs-person", "unreachable", "capped"]);
const SLEEPING = new Set(["archived", "archiving"]);

/** `wakeRetries`: how often the run was queued again because its computer did not wake (routine-wake-retry.ts); it counts
 * only while the run has not started since (`startedAt`, `retried`). */
export interface RunLike { routineId: string; botId: string; target: string; runOn?: string; computer?: string; wakeRetries?: number; startedAt?: number; retried?: string }
interface Machine { id: string; state: string }

export interface RunComputerGateDeps<R extends RunLike = RunLike> {
  /** The owner key of the cloud computer this run's turns use, or null when they use none. */
  computerOf(run: R): string | null;
  find(owner: string): Promise<Machine | null>;
  /** Wakes the owner's sleeping computer, never creates one, or says why it did not wake (cloud-computer-lifecycle.ts). */
  wake(owner: string, machine: Machine, budgetMs: number, signal?: AbortSignal): Promise<WakeResult>;
  /** It was found up: its waits that did not wake it are over (cloud-computer-lifecycle.ts). */
  up?(boxId: string): void;
  /** Replaces a computer that keeps not waking, within every guard (boat-wake-heal.ts), unless `signal` aborted before it
   * began; `next`: look the owner's computer up again. Absent, none is replaced. */
  replaceIfStuck?(owner: string, boxId: string, signal?: AbortSignal): Promise<{ next: boolean; why: string }>;
  awaitAnswer(boxId: string, opts: { woke: boolean; deadline: number; signal?: AbortSignal }): Promise<BoatAnswer>;
  /** Why the recovery left the owner's silent computer as it is, when it decided that at or after `since`. */
  verdict(owner: string, since: number): RecoveryVerdict | null;
  recoveryState(owner: string): CloudComputerRecoveryState | null;
  /** Reads the computer's disk and frees space on it when it is nearly full; resolves when the run may start or `signal`
   * aborts. A number: the disk is still that many percent full, and the run starts all the same. */
  disk?(boxId: string, signal?: AbortSignal): Promise<number | null | void>;
  /** Where the routines whose runs used the cloud computer are kept across restarts, so the first run after one is held too. */
  remember?: { load(): string[]; save(ids: string[]): void };
  /** Restarts the owner's idle window, so the wait itself does not put the computer to sleep. */
  used(owner: string): void;
  /** The routine whose run is active in this bot's thread, if one is. */
  routineOf(botId: string, threadId: string): string | null;
  log(line: string): void;
  now?(): number;
}

/** The line for a run whose computer did not wake, by why (boat-wake-reason.ts); null when the run starts all the same (the
 * computer is gone: its turn makes a new one). A plan's own limit is said as that limit: its hours are not tried again,
 * its computers all in use or its use not checkable are, minutes later (RUN_WAKE_PASSING_LIMITS); a refusal a later try would meet too
 * (a rejected key, a subscription that ended, a computer the provider cannot resume as it is) is the provider's refusal;
 * anything that may pass (a computer still stopping or asleep, a relay or provider that did not answer, starts made too
 * often) is "did not wake", which is tried again a few minutes later (routine-wake-retry.ts). */
const PLAN_LIMIT = { plan_hours: "hours_used", plan_computers: "at_once", usage_unknown: "usage_unavailable" } as const;
function wakeLine(result: Extract<WakeResult, { ok: false }>): string | null {
  const { reason, retry } = result.verdict;
  if (reason === "gone") return null;
  if (reason === "plan_hours" || reason === "plan_computers" || reason === "usage_unknown") {
    // The limit's own numbers when the refusal carried them; else the limit alone (a take-back refused by it, say).
    const found = result.error as { boatLimit?: unknown; message?: unknown } | undefined;
    const limit = cloudLimitFromBody(found?.boatLimit) ?? { reason: PLAN_LIMIT[reason] };
    return runWakeLimitedLine(cloudLimitSentence({ message: typeof found?.message === "string" ? found.message : "", limit }) ?? "");
  }
  return retry === "never" ? RUN_COMPUTER_LINES.wakeRefused : RUN_COMPUTER_LINES.noWake;
}

/** The provider did not answer the lookup at all: a time-out, or no answer from it (findBoat marks that `transient`). */
const unanswered = (error: unknown): boolean =>
  (error as { transient?: unknown } | null)?.transient === true || (error instanceof Error && error.name === "TimeoutError");

const VERDICT_LINE: Record<RecoveryVerdict, string> = {
  "restart-failed": RUN_COMPUTER_LINES.afterRestart, "person-busy": RUN_COMPUTER_LINES.personBusy,
  "restart-limited": RUN_COMPUTER_LINES.restartLimited, shared: RUN_COMPUTER_LINES.shared,
};

export function createRunComputerGate<R extends RunLike = RunLike>(deps: RunComputerGateDeps<R>) {
  const now = deps.now ?? Date.now;
  /** Routines whose runs have used the cloud computer. */
  const usesComputer = new Set<string>(deps.remember?.load().slice(-MAX_ROUTINES) ?? []);
  /** Threads whose latest computer call got no answer, with the bot whose turn it was. */
  const silent = new Map<string, string>();
  /** Routines whose run started with the disk still almost full, then the threads of those runs once they use the computer. */
  const startedFull = new Set<string>();
  const fullThreads = new Set<string>();

  /** Why the run cannot start, with what the operators' log says about it; null when it may start. */
  async function ready(owner: string, routineId: string, retrying: boolean, signal?: AbortSignal): Promise<{ line: string; detail?: string } | null> {
    const line = (text: string) => ({ line: text });
    const began = now();
    // A lookup that fails lets the run start, and its turn reports the trouble; but a run tried again because its computer
    // did not wake already found it asleep, and a lookup the provider does not answer now is the same outage. A lookup
    // it answered with a refusal (a rejected key) is the turn's to report.
    const found = await deps.find(owner).then((machine) => machine, (error: unknown) => retrying && unanswered(error) ? RUN_COMPUTER_LINES.noWake : null);
    if (typeof found === "string") return { line: found, detail: "the provider did not answer the computer's lookup, on a try after one that did not wake" };
    let machine = found;
    if (!machine || signal?.aborted) return null;
    if (READY.has(machine.state)) deps.up?.(machine.id);
    let woke = false;
    // The computer as it is now, after a replacement: null when there is none (the run's turn makes one).
    const lookAgain = async (why: string) => {
      deps.log(`routine ${routineId}: its cloud computer (${owner}) keeps not waking: ${why}`);
      return deps.find(owner).catch(() => null);
    };
    if (SLEEPING.has(machine.state)) {
      // One that already keeps not waking is replaced before it is woken again.
      const before = await deps.replaceIfStuck?.(owner, machine.id, signal).catch((error: unknown) => ({ next: false, why: String(error) }));
      if (before?.next) {
        const current = await lookAgain(before.why);
        if (!current || signal?.aborted) return null;
        woke = current.id !== machine.id;
        machine = current;
      }
    }
    if (SLEEPING.has(machine.state)) {
      const woken = await deps.wake(owner, machine, WAKE_BUDGET_MS, signal);
      if (signal?.aborted) return null;
      if (!woken.ok) {
        // The wait just recorded may be the one that meets the rule.
        const after = woken.verdict.reason === "gone" ? null : await deps.replaceIfStuck?.(owner, machine.id, signal).catch((error: unknown) => ({ next: false, why: String(error) }));
        if (!after?.next) {
          const said = wakeLine(woken);
          return said === null ? null : { line: said, detail: after ? `${woken.detail}; ${after.why}` : woken.detail };
        }
        const current = await lookAgain(after.why);
        if (!current || signal?.aborted) return null;
        if (SLEEPING.has(current.state)) return { line: RUN_COMPUTER_LINES.noWake, detail: `${woken.detail}; ${after.why}; the new computer is not up yet` };
        machine = current;
      } else machine = woken.machine;
      woke = true;
    }
    const deadline = now() + RUN_COMPUTER_WAIT_MS;
    for (;;) {
      if (signal?.aborted) return null;
      deps.used(owner);
      const answer = await deps.awaitAnswer(machine.id, { woke, deadline, ...(signal ? { signal } : {}) });
      if (answer.ok && !signal?.aborted && typeof await deps.disk?.(machine.id, signal).catch(() => null) === "number") {
        if (startedFull.size >= MAX_ROUTINES) startedFull.clear();
        startedFull.add(routineId);
      }
      if (answer.ok || signal?.aborted) return null;
      // A verdict from before this wait belongs to an earlier silence, not this one.
      const why = deps.verdict(owner, began);
      if (why) return line(VERDICT_LINE[why]);
      const state = deps.recoveryState(owner);
      if ((state && ENDED.has(state)) || now() >= deadline - 5_000) {
        // The recovery writes its verdict before it ends; read once more in case it ended between the two reads above.
        const late = deps.verdict(owner, began);
        return line(late ? VERDICT_LINE[late] : RUN_COMPUTER_LINES.noAnswer);
      }
      woke = true;
    }
  }

  return {
    /** null: nothing to wait for. Otherwise resolves null once the computer answers, or with why the run cannot start. */
    prepare(run: R, signal?: AbortSignal): Promise<string | null> | null {
      if (run.target !== "bot" || !usesComputer.has(run.routineId)) return null;
      const owner = deps.computerOf(run);
      if (!owner) return null;
      startedFull.delete(run.routineId);
      return ready(owner, run.routineId, (run.wakeRetries ?? 0) > 0 && run.startedAt == null && run.retried === undefined, signal).then((found) => {
        if (found) deps.log(`routine ${run.routineId}: its cloud computer (${owner}) was not ready: ${found.line}${found.detail ? ` [${found.detail}]` : ""}`);
        return found?.line ?? null;
      }, (error) => {
        // A lookup that fails is the turn's to report in its own words.
        deps.log(`routine ${run.routineId}: could not check its cloud computer: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      });
    },
    /** After each computer call of a turn: whether the computer answered it. */
    callSettled(botId: string, threadId: string, answered: boolean): void {
      if (!answered) { silent.set(threadId, botId); return; }
      silent.delete(threadId);
      const routineId = deps.routineOf(botId, threadId);
      if (routineId && startedFull.delete(routineId)) {
        if (fullThreads.size >= MAX_ROUTINES) fullThreads.clear();
        fullThreads.add(threadId);
      }
      if (!routineId || usesComputer.has(routineId)) return;
      if (usesComputer.size >= MAX_ROUTINES) usesComputer.delete(usesComputer.values().next().value!);
      usesComputer.add(routineId);
      deps.remember?.save([...usesComputer]);
    },
    /** When a turn ends: the note for an unattended run that ended well although its last computer call got no answer,
     * and for one that used a computer whose disk was still almost full when it started, however it ended.
     * The run stays done. A turn that failed is the scheduler's to start once more, as any failed run is. */
    turnEnded(threadId: string, ok: boolean): string | null {
      const botId = silent.get(threadId);
      silent.delete(threadId);
      const unanswered = ok && botId !== undefined && deps.routineOf(botId, threadId) ? RUN_COMPUTER_LINES.lastCallUnanswered : null;
      const full = fullThreads.delete(threadId) ? RUN_COMPUTER_LINES.diskStillFull : null;
      return full && unanswered ? `${full} ${unanswered}` : full ?? unanswered;
    },
  };
}
