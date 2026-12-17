// Whether a bot's cloud computer that keeps not waking should be replaced by itself, read from the waits the lifecycle
// owner recorded for it (cloud-computer-lifecycle.ts: each with its typed reason, kept across restarts). The replacement
// itself, its limits and every guard on the computer are the recovery's (boat-recovery.ts neverWakes): stopped, renamed
// and kept with its files, its place at once freed at the relay, and the bot given a new computer.
//
// Replaced:
// - at once, when the last wait's reason says this computer as it is never wakes and a new one would (the relay's
//   cannot-wake on a refusal about the computer itself, or its kept data expired at the provider);
// - after WAKE_HEAL.misses waits in a row that found it still stopping or asleep (nothing refused it: it just never came
//   up), spread over at least WAKE_HEAL.spanMs, so one routine's own few tries are not enough.
// Never replaced, whatever came before: a last wait that failed for the plan, the account or the service (a limit, a
// refusal of the key or subscription, a relay or provider that did not answer), a computer that is gone (the next start
// makes one) or broken (the broken-computer recovery's), and any of it while another of this Cloud's computers also did
// not wake lately: several at once is the provider's trouble, which a new computer would not fix and which must not use up
// the plan's creates.
import type { MissRecord } from "./host/cloud-computer-lifecycle.ts";

const MINUTE_MS = 60_000;
export const WAKE_HEAL = {
  /** Waits in a row that found the computer still stopping or asleep. */
  misses: 3,
  /** From the first of them to the last, at least: a routine's tries (5, 12 and 20 minutes after its time) span 15. */
  spanMs: 30 * MINUTE_MS,
  /** Another computer of this Cloud that did not wake within this long: none is replaced. */
  outageMs: 30 * MINUTE_MS,
} as const;

/** Nothing refused it: it just did not come up. */
const STAYED_DOWN = new Set<MissRecord["reason"]>(["still_stopping", "still_asleep", "not_ready_yet", "waking"]);
/** The computer itself never wakes as it is, and a new one would (the relay sets `newComputerHelps` only then). */
const NEVER_AS_IT_IS = new Set<MissRecord["reason"]>(["cannot_wake", "snapshot_expired"]);

export type WakeHealDecision = { replace: true; why: string } | { replace: false; why: string };

/** `misses`: this computer's waits that did not wake it since it last woke, oldest first. `othersMissedAt`: when each of
 * this Cloud's other computers last did not wake. */
export function shouldReplace(misses: readonly MissRecord[], othersMissedAt: readonly number[], now: number): WakeHealDecision {
  const last = misses.at(-1);
  if (!last) return { replace: false, why: "no wait has failed to wake it" };
  if (othersMissedAt.some((at) => now - at < WAKE_HEAL.outageMs)) {
    return { replace: false, why: `another of this Cloud's computers also did not wake in the last ${WAKE_HEAL.outageMs / MINUTE_MS} minutes` };
  }
  if (NEVER_AS_IT_IS.has(last.reason) && last.newComputerHelps) return { replace: true, why: `${last.reason}: it does not wake as it is, and a new computer would` };
  if (!STAYED_DOWN.has(last.reason)) return { replace: false, why: `its last wait failed for a reason a new computer would not fix (${last.reason})` };
  let first = misses.length - 1;
  while (first > 0 && STAYED_DOWN.has(misses[first - 1]!.reason)) first -= 1;
  const run = misses.slice(first), span = last.at - run[0]!.at, minutes = Math.round(span / MINUTE_MS);
  if (run.length >= WAKE_HEAL.misses && span >= WAKE_HEAL.spanMs) return { replace: true, why: `it stayed down (${last.reason}) ${run.length} times in a row over ${minutes} minutes` };
  return { replace: false, why: run.length < WAKE_HEAL.misses
    ? `it stayed down (${last.reason}) ${run.length} of the ${WAKE_HEAL.misses} times in a row before it is replaced`
    : `it stayed down ${run.length} times in a row, but over ${minutes} of the ${WAKE_HEAL.spanMs / MINUTE_MS} minutes before it is replaced` };
}

/** What became of a look at a computer that keeps not waking. `next`: look the owner's computer up again and go on with
 * what is there (a new one, or the old one, ready after all, or none: the next start makes one). `why`: for the log. */
export interface WakeHealOutcome { next: boolean; why: string; /** Nothing to say: no wait has failed to wake it. */ quiet?: true }

export interface WakeHealingDeps {
  lifecycle: { misses(boxId: string): readonly MissRecord[]; othersMissedAt(boxId: string): number[]; forget(boxId: string): void };
  /** The recovery's replacement (boat-recovery.ts neverWakes), with every guard and limit of its own. */
  replace(owner: string, boxId: string, ctx: { why: string; turn?: { threadId: string; generation: string }; onReplacing?(): void }):
    Promise<{ kind: "answers" | "replaced" | "gone" } | { kind: "kept"; why: string }>;
  now?: () => number;
}

/** The rule above, then the recovery's replacement when it says so. Asked before a wake (a computer that already met the
 * rule is not woken again first) and after one that did not wake. */
export function createWakeHealing(deps: WakeHealingDeps) {
  const now = deps.now ?? Date.now;
  return {
    async replaceIfStuck(owner: string, boxId: string, ctx: { turn?: { threadId: string; generation: string }; onReplacing?(): void } = {}): Promise<WakeHealOutcome> {
      const misses = deps.lifecycle.misses(boxId);
      if (!misses.length) return { next: false, why: "no wait has failed to wake it", quiet: true };
      const decision = shouldReplace(misses, deps.lifecycle.othersMissedAt(boxId), now());
      if (!decision.replace) return { next: false, why: `not replaced: ${decision.why}` };
      const outcome = await deps.replace(owner, boxId, { why: decision.why, ...(ctx.turn ? { turn: ctx.turn } : {}), ...(ctx.onReplacing ? { onReplacing: ctx.onReplacing } : {}) });
      if (outcome.kind === "kept") return { next: false, why: `not replaced: ${outcome.why}` };
      if (outcome.kind !== "answers") deps.lifecycle.forget(boxId);
      return { next: true, why: outcome.kind === "replaced" ? `set aside for a new computer: ${decision.why}` : outcome.kind === "gone" ? "it is gone" : "it is ready after all" };
    },
  };
}

export type WakeHealing = ReturnType<typeof createWakeHealing>;
