// A bot's cloud computer that keeps not waking is replaced by itself, the way a silent one already is (boat-recovery.ts
// neverWakes: stopped, renamed and kept with its files for seven days, and the bot given a new computer). This module only
// decides whether a wait that did not wake (boat-wake.ts WakeMiss) is one a new computer would fix, and when enough of
// them were seen; the replacement, its limits and every guard on the computer itself are the recovery's.
//
// Counted: a wait that ended with the computer still asleep (`archived` or `archiving`) and nothing else wrong: the
// provider kept answering its resumes "not yet", or never finished archiving it. Replaced after WAKE_HEAL.misses such
// waits in a row, spread over at least WAKE_HEAL.spanMs, or at once when the Cloud's relay answers that the computer
// cannot wake as it is (it saw the provider refuse its resumes the same way for minutes).
//
// Never replaced, and the count starts again: a refusal by a plan or rate limit (429), a payment or key refusal (401, 402,
// 403), a relay or provider that did not answer or failed (5xx, no status), a state that could not be read, a computer
// that is gone (the next start makes a new one), or broken (`error`: the broken-computer recovery's), and any of it while
// another of this installation's computers also did not wake lately: several at once is the provider's trouble, which a
// new computer would not fix and which must not use up the plan's creates.
import type { WakeTimeoutContext, WakeTimeoutOutcome } from "./boat-recovery.ts";
import { describeWakeMiss, wakeMissOf, type WakeMiss } from "./boat-wake.ts";

const MINUTE_MS = 60_000;
export const WAKE_HEAL = {
  /** Waits in a row that found the computer asleep and could not wake it. */
  misses: 3,
  /** From the first of them to the last, at least: a routine's tries (5, 12 and 20 minutes after its time) span 15. */
  spanMs: 30 * MINUTE_MS,
  /** Another computer of this installation that did not wake within this long: none is replaced. */
  outageMs: 30 * MINUTE_MS,
} as const;

const ASLEEP = new Set(["archived", "archiving"]);

/** What one wait that did not wake says. `outside`: a failure a new computer would not fix. `asleep`: counted. `cannot`:
 * replaced at once. */
export type WakeMissKind = { kind: "outside" | "asleep" | "cannot"; why: string };

export function classifyWakeMiss(miss: WakeMiss | null): WakeMissKind {
  if (!miss) return { kind: "outside", why: "the computer was not found when it was to be woken; the next start makes a new one" };
  const status = miss.error?.status;
  if (miss.error) {
    if (status === undefined || status >= 500) return { kind: "outside", why: "the cloud computer service did not answer or failed" };
    if (status === 429) return { kind: "outside", why: `a plan or rate limit (${miss.error.reason ?? miss.error.code ?? "429"})` };
    if (status === 401 || status === 402 || status === 403) return { kind: "outside", why: `the account or plan was refused (${status})` };
    if (status === 404 || status === 410) return { kind: "outside", why: "the computer is gone; the next start makes a new one" };
  }
  if (miss.resume?.cannotWake) return { kind: "cannot", why: `the Cloud's relay says it cannot wake as it is (${miss.resume.code ?? miss.resume.status ?? "refused"})` };
  if (miss.state === null) return { kind: "outside", why: "its state could not be read" };
  if (miss.state === "error" || miss.state === "cancelled") return { kind: "outside", why: `the provider reports it ${miss.state}; the broken-computer recovery handles it` };
  if (!ASLEEP.has(miss.state)) return { kind: "outside", why: `the provider reports it ${miss.state}` };
  // A resume refused by a limit or by a failure on the provider's side is that failure, not this computer's.
  const resumed = miss.resume?.status;
  if (resumed !== undefined && (resumed === 429 || resumed === 401 || resumed === 402 || resumed === 403 || resumed >= 500)) {
    return { kind: "outside", why: `its resume was answered ${resumed}${miss.resume?.code ? ` ${miss.resume.code}` : ""}` };
  }
  return { kind: "asleep", why: `it stayed ${miss.state}${miss.resumes ? "" : " and no resume was taken"}` };
}

/** `replace`: hand the computer to the recovery. Otherwise why not (yet). */
export type WakeHealDecision = { replace: true; why: string } | { replace: false; why: string; outside: boolean };

export function createWakeHeal(options: { now?: () => number } = {}) {
  const now = options.now ?? Date.now;
  /** Per computer: the counted waits in a row (when the first and the last ended). */
  const runs = new Map<string, { owner: string; count: number; first: number; last: number }>();
  /** When each computer last did not wake, whatever the reason: for the outage guard. */
  const lately = new Map<string, number>();

  return {
    /** A wait for `owner`'s computer that ended without it ready. */
    missed(owner: string, boxId: string, miss: WakeMiss | null): WakeHealDecision {
      const at = now();
      for (const [other, when] of lately) if (at - when >= WAKE_HEAL.outageMs) lately.delete(other);
      const others = [...lately.keys()].filter((other) => other !== boxId).length;
      lately.set(boxId, at);
      const seen = classifyWakeMiss(miss);
      if (seen.kind === "outside") { runs.delete(boxId); return { replace: false, why: seen.why, outside: true }; }
      if (others > 0) {
        runs.delete(boxId);
        return { replace: false, outside: true, why: `${others === 1 ? "another" : `${others} other`} of this installation's computers also did not wake in the last ${WAKE_HEAL.outageMs / MINUTE_MS} minutes` };
      }
      if (seen.kind === "cannot") return { replace: true, why: seen.why };
      const run = runs.get(boxId);
      const next = run && run.owner === owner ? { owner, count: run.count + 1, first: run.first, last: at } : { owner, count: 1, first: at, last: at };
      runs.set(boxId, next);
      if (next.count >= WAKE_HEAL.misses && next.last - next.first >= WAKE_HEAL.spanMs) {
        return { replace: true, why: `${seen.why}, ${next.count} times in a row over ${Math.round((next.last - next.first) / MINUTE_MS)} minutes` };
      }
      const minutes = Math.round((next.last - next.first) / MINUTE_MS);
      return { replace: false, outside: false, why: next.count < WAKE_HEAL.misses ? `${seen.why} (${next.count} of the ${WAKE_HEAL.misses} in a row before it is replaced)`
        : `${seen.why} (${next.count} in a row, but over ${minutes} of the ${WAKE_HEAL.spanMs / MINUTE_MS} minutes before it is replaced)` };
    },
    /** It woke, or was replaced: its count starts again. */
    woke(boxId: string): void { runs.delete(boxId); lately.delete(boxId); },
  };
}

export type WakeHeal = ReturnType<typeof createWakeHeal>;

/** What became of a wait that did not wake. `next`: look the owner's computer up again and go on with what is there (a
 * new one, or the old one that answers after all). `why`: for the operators' log, with what the wait saw. */
export interface WakeHealOutcome { next: boolean; why: string; miss: WakeMiss | null }

/** The decision above, then the recovery's replacement when it says so. */
export function createWakeHealing(deps: {
  replace(owner: string, boxId: string, ctx: WakeTimeoutContext & { why: string }): Promise<WakeTimeoutOutcome>;
  heal?: WakeHeal;
  missOf?(boxId: string, since?: number): WakeMiss | null;
}) {
  const heal = deps.heal ?? createWakeHeal();
  const missOf = deps.missOf ?? wakeMissOf;
  return {
    /** `since`: when this wake began, so an older wait's record is not read as this one's. */
    async failed(owner: string, boxId: string, ctx: Omit<WakeTimeoutContext, "onRestarting"> & { since?: number } = {}): Promise<WakeHealOutcome> {
      const miss = missOf(boxId, ctx.since), saw = describeWakeMiss(miss), decision = heal.missed(owner, boxId, miss);
      if (!decision.replace) return { next: false, why: `${saw}. Not replaced: ${decision.why}`, miss };
      const outcome = await deps.replace(owner, boxId, { why: decision.why, ...(ctx.turn ? { turn: ctx.turn } : {}), ...(ctx.onReplacing ? { onReplacing: ctx.onReplacing } : {}) });
      if (outcome.kind === "kept") return { next: false, why: `${saw}. Not replaced: ${outcome.why}`, miss };
      heal.woke(boxId);
      return { next: true, why: `${saw}. ${outcome.kind === "replaced" ? "Set aside for a new computer" : outcome.kind === "gone" ? "It is gone" : "It is ready after all"}: ${decision.why}`, miss };
    },
    woke: (boxId: string) => heal.woke(boxId),
  };
}

export type WakeHealing = ReturnType<typeof createWakeHealing>;
