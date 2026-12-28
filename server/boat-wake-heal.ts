// Whether a bot's cloud computer that keeps not waking should be replaced by itself, read from the waits the lifecycle
// owner recorded for it (cloud-computer-lifecycle.ts: each with its typed reason, kept across restarts). The replacement
// itself, its limits and every guard on the computer are the recovery's (boat-recovery.ts neverWakes): stopped, renamed and
// set aside with its files for DEAD_COMPUTER.setAsideKeepMs (seven days, then deleted by the recovery's sweep), its place at
// once freed at the relay, and the bot given a new computer. Only the plan's included computers: never one on a person's
// own provider key, where a new computer would be made on their own account.
//
// Replaced:
// - at once, when the last wait's typed reason from the relay says this computer as it is never wakes and a new one would
//   (`newComputerHelps`: its cannot-wake on a refusal about the computer itself, or its kept data expired);
// - after WAKE_HEAL.misses waits in a row that found it stuck stopping (`archiving` the whole wait, its take-back resume
//   refused or ignored), spread over at least WAKE_HEAL.spanMs, and, where the relay says since when it has been so
//   (`stateSince`), with that unchanged across them: a computer that never left its stop.
// A wait in which the provider accepted the take-back resume and the computer still read `archiving` to its end counts: a
// provider that accepts resumes and changes nothing is a stuck computer too. Never counted: a wait that ended while the
// provider was working on it ("resume in progress", "not ready yet", asleep with its resumes taken): a slow provider is not
// a stuck computer. A run is broken where the computer may have left its stop: its `stateSince` moved, or the relay says a
// resume was accepted between two waits (`resumedAt`: something else woke it meanwhile). Never replaced: a last wait that failed for the plan, the
// account or the service (a limit, a refused key or subscription, a relay or provider that did not answer), a computer gone
// (the next start makes one) or broken (the broken-computer recovery's), while the relay holds replacements (`replace:
// "hold"`: an operator's switch, or many Clouds stuck at once), and while another of this Cloud's computers also did not
// wake lately: the provider's trouble, which a new computer would not fix and which must not use up the plan's creates.
import { READY, SLEEPING_BOAT_STATES } from "./boat-constants.ts";
import type { MissRecord } from "./host/cloud-computer-lifecycle.ts";

const MINUTE_MS = 60_000;
export const WAKE_HEAL = {
  /** Waits in a row that found the computer stuck stopping. */
  misses: 3,
  /** From the first of them to the last, at least: an hourly routine's three occurrences. */
  spanMs: 60 * MINUTE_MS,
  /** Another computer of this Cloud that did not wake within this long: none is replaced. */
  outageMs: 30 * MINUTE_MS,
} as const;

/** A computer that never woke is replaced at most once per bot in `perBotMs` (one the person took back since still counts),
 * and an installation replaces at most `perDay` such computers a day: on top of every automatic replacement's own limits
 * (DEAD_COMPUTER). One whose set-aside the provider refused (it would not stop or rename it) is tried again after
 * `unchangedRetryMs`. */
export const WAKE_REPLACEMENTS = { perBotMs: 6 * 60 * MINUTE_MS, perDay: 3, unchangedRetryMs: 30 * MINUTE_MS };

/** Why the recovery does not set aside `boxId`, a computer of `owner` that never woke, now; null when WAKE_REPLACEMENTS allow it.
 * `records`: the recovery's replacements (boat-replacements.json). */
export function wakeReplaceLimited(records: readonly { owner: string; boxId: string; at: number; wake?: true; manual?: true; unchanged?: true; refusedAt?: number }[],
  owner: string, boxId: string, now: number): string | null {
  const woke = records.filter((entry) => entry.wake && !entry.manual && !entry.unchanged), hours = WAKE_REPLACEMENTS.perBotMs / (60 * MINUTE_MS);
  if (woke.some((entry) => entry.owner === owner && now - entry.at < WAKE_REPLACEMENTS.perBotMs)) return `this bot's computer was already replaced for not waking in the last ${hours} hours`;
  if (woke.filter((entry) => now - entry.at < 24 * 60 * MINUTE_MS).length >= WAKE_REPLACEMENTS.perDay) return `this installation already replaced ${WAKE_REPLACEMENTS.perDay} computers for not waking today`;
  const refused = records.find((entry) => entry.boxId === boxId && entry.unchanged), refusedAt = refused ? refused.refusedAt ?? refused.at : -Infinity;
  if (now - refusedAt < WAKE_REPLACEMENTS.unchangedRetryMs) return `the provider would not stop or rename it ${Math.round((now - refusedAt) / MINUTE_MS)} minutes ago; tried again after ${WAKE_REPLACEMENTS.unchangedRetryMs / MINUTE_MS}`;
  return null;
}

/** Whether `box`, the relay's or the provider's own object for this computer as just read, is still as its `last` wait left
 * it: null then, else what to do instead of replacing it. A relay that sends no `stateSince` or `resumedAt` says nothing by it. */
export function movedOn(box: unknown, boxId: string, last?: Pick<MissRecord, "at" | "stateSince">): { kind: "answers" } | { kind: "kept"; why: string } | null {
  const seen = (box ?? {}) as { id?: unknown; state?: unknown; replace?: unknown; stateSince?: unknown; resumedAt?: unknown };
  if (seen.id !== boxId || typeof seen.state !== "string") return { kind: "kept", why: "its state could not be read" };
  if (seen.replace === "hold") return { kind: "kept", why: "the Cloud's relay holds automatic replacements now" };
  if (READY.has(seen.state)) return { kind: "answers" };
  if (!SLEEPING_BOAT_STATES.has(seen.state)) return { kind: "kept", why: `the provider now reports it ${seen.state}` };
  const time = (value: unknown) => typeof value === "string" ? Date.parse(value) : NaN;
  const stateSince = time(seen.stateSince), resumedAt = time(seen.resumedAt);
  if (last && (resumedAt > last.at || (last.stateSince !== undefined && Number.isFinite(stateSince) && stateSince !== last.stateSince))) {
    return { kind: "kept", why: "something woke it, or it left its stop, since its last wait" };
  }
  return null;
}

/** It never left its stop: nothing was working on it. */
const STUCK = new Set<MissRecord["reason"]>(["still_stopping"]);
/** The computer itself never wakes as it is, and a new one would (the relay sets `newComputerHelps` only then). */
const NEVER_AS_IT_IS = new Set<MissRecord["reason"]>(["cannot_wake", "snapshot_expired"]);

export type WakeHealDecision = { replace: true; why: string } | { replace: false; why: string };

/** `misses`: this computer's waits that did not wake it since it last woke, oldest first. `othersMissedAt`: when each of
 * this Cloud's other computers last did not wake. */
export function shouldReplace(misses: readonly MissRecord[], othersMissedAt: readonly number[], now: number): WakeHealDecision {
  const last = misses.at(-1);
  if (!last) return { replace: false, why: "no wait has failed to wake it" };
  if (last.hold) return { replace: false, why: "the Cloud's relay holds automatic replacements now" };
  if (othersMissedAt.some((at) => now - at < WAKE_HEAL.outageMs)) {
    return { replace: false, why: `another of this Cloud's computers also did not wake in the last ${WAKE_HEAL.outageMs / MINUTE_MS} minutes` };
  }
  if (NEVER_AS_IT_IS.has(last.reason) && last.newComputerHelps) return { replace: true, why: `${last.reason}: it does not wake as it is, and a new computer would` };
  if (!STUCK.has(last.reason)) return { replace: false, why: `its last wait did not find it stuck stopping (${last.reason})` };
  // The waits in a row that found it stuck in the same stop: one whose relay-seen start of that state moved is a new stop.
  let first = misses.length - 1;
  while (first > 0 && !misses[first]!.resumedBetween && STUCK.has(misses[first - 1]!.reason) && !misses[first - 1]!.hold
    && (misses[first - 1]!.stateSince === undefined || last.stateSince === undefined || misses[first - 1]!.stateSince === last.stateSince)) first -= 1;
  const run = misses.slice(first), span = last.at - run[0]!.at, minutes = Math.round(span / MINUTE_MS);
  if (run.length >= WAKE_HEAL.misses && span >= WAKE_HEAL.spanMs) return { replace: true, why: `it stayed stuck stopping ${run.length} times in a row over ${minutes} minutes` };
  return { replace: false, why: run.length < WAKE_HEAL.misses
    ? `it stayed stuck stopping ${run.length} of the ${WAKE_HEAL.misses} times in a row before it is replaced`
    : `it stayed stuck stopping ${run.length} times in a row, but over ${minutes} of the ${WAKE_HEAL.spanMs / MINUTE_MS} minutes before it is replaced` };
}

/** What became of a look at a computer that keeps not waking. `next`: look the owner's computer up again and go on with
 * what is there (a new one, or the old one, ready after all, or none: the next start makes one). `why`: for the log. */
export interface WakeHealOutcome { next: boolean; why: string; /** Nothing to say: no wait has failed to wake it. */ quiet?: true }

/** Who asks for a computer to be replaced. */
export interface WakeHealAsker {
  /** The turn waiting for the computer: it is not in its own way. */
  turn?: { threadId: string; generation: string };
  /** Aborted once nothing waits for the computer any more: nothing is replaced then, unless it already began. */
  signal?: AbortSignal;
  /** Called only once every guard passed and the computer is being set aside. */
  onReplacing?(): void;
}

export interface WakeHealingDeps {
  lifecycle: { misses(boxId: string): readonly MissRecord[]; othersMissedAt(boxId: string): number[]; up(boxId: string): void; forget(boxId: string): void };
  /** Runs `work` after everything else the recovery does about this owner's computer. */
  lane<T>(owner: string, work: () => Promise<T>): Promise<T>;
  /** The recovery's replacement (boat-recovery.ts neverWakes), with every guard and limit of its own; called in the lane. */
  replace(owner: string, boxId: string, ctx: WakeHealAsker & { why: string; last: MissRecord }): Promise<{ kind: "answers" | "replaced" | "gone" } | { kind: "kept"; why: string }>;
  now?: () => number;
}

/** The rule above, then the recovery's replacement when it says so. Asked before a wake (a computer that already met the
 * rule is not woken again first) and after one that did not wake. */
export function createWakeHealing(deps: WakeHealingDeps) {
  const now = deps.now ?? Date.now;
  const decide = (boxId: string) => shouldReplace(deps.lifecycle.misses(boxId), deps.lifecycle.othersMissedAt(boxId), now());
  return {
    async replaceIfStuck(owner: string, boxId: string, asker: WakeHealAsker = {}): Promise<WakeHealOutcome> {
      if (!deps.lifecycle.misses(boxId).length) return { next: false, why: "no wait has failed to wake it", quiet: true };
      const early = decide(boxId);
      if (!early.replace) return { next: false, why: `not replaced: ${early.why}` };
      return deps.lane(owner, async () => {
        const last = deps.lifecycle.misses(boxId).at(-1);
        if (!last) return { next: true, why: "it woke or was replaced meanwhile" };
        const decision = decide(boxId);
        if (!decision.replace) return { next: false, why: `not replaced: ${decision.why}` };
        const outcome = await deps.replace(owner, boxId, { ...asker, why: decision.why, last });
        if (outcome.kind === "kept") return { next: false, why: `not replaced: ${outcome.why}` };
        if (outcome.kind === "answers") deps.lifecycle.up(boxId); else deps.lifecycle.forget(boxId);
        return { next: true, why: outcome.kind === "replaced" ? `set aside for a new computer: ${decision.why}` : outcome.kind === "gone" ? "it is gone" : "it is ready after all" };
      });
    },
  };
}

export type WakeHealing = ReturnType<typeof createWakeHealing>;
