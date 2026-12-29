// The one owner of a bot's cloud computer's waking and lifetime on this Cloud. Every wake (a routine's run, a bot's turn)
// goes through `wake`, which says whether the computer is up or, as one typed reason (boat-wake-reason.ts), why not; the
// routine runner and the turn act on that reason instead of re-reading the provider and collapsing every failure into
// "did not wake". What each computer last did is kept here, across restarts (`cloud-computer-lifecycle.json`):
//
//   ready ──(the app's idle stop, the provider's own deadline, the relay's hours stop)──▶ stopping ──▶ asleep
//   asleep / stopping ──wake──▶ ready                     (a resume starts the provider's lifetime again: `startedAt`)
//   asleep / stopping ──wake that did not wake──▶ failed(reason)   (each such wait is a `miss`, kept with its reason)
//   failed ──a later wake that wakes it──▶ ready           (its misses are forgotten)
//
// What happens to a computer that keeps failing (replacing it) is decided on top of these records, never here.
//
// Its lifetime: a computer stops by itself at the provider's deadline, which counts from its create or its last resume,
// never from use (the provider's auto-stop docs). A computer in use is renewed (`PATCH {ttlSeconds}`: the deadline becomes
// now plus LIFETIME_SECONDS) once that deadline is less than RENEW_WITHIN_MS away. The deadline is the provider's own
// `archiveAfter` when a read of the computer gave it, else its last start here plus the lifetime; a computer this Cloud
// has no start for (it was running before this record existed) is counted from when it was first seen. A relay that does
// not take the renewal (one before it allowed `ttlSeconds` on a plan computer answers 400 `invalid_name`) is not asked again
// by this process; the computer then stops at its deadline and wakes at its next use, as before.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "../atomic.ts";
import * as boat from "../boat.ts";
import { describeWakeMiss, deadlineOf, errorAnswer, noteDeadline, wakeMissOf, type WakeMiss } from "../boat-wake.ts";
import { describeVerdict, verdictOfAnswer, verdictOfMiss, type WakeVerdict } from "../boat-wake-reason.ts";
import { DATA_DIR, type AppConfig } from "../config.ts";

export const LIFETIME_SECONDS = 8 * 60 * 60;
/** Renewed once the deadline is this close. */
export const RENEW_WITHIN_MS = 2 * 60 * 60_000;
/** One renewal try per computer in this long at most, whatever its answer. */
const RENEW_GAP_MS = 10 * 60_000;
/** Misses kept per computer, and computers kept. */
const MISSES_KEPT = 20, COMPUTERS_KEPT = 200;
/** A computer's record is forgotten this long after it was last touched. */
const RECORD_KEPT_MS = 14 * 24 * 60 * 60_000;
const SLEEPING = new Set(["archived", "archiving"]);

interface Machine { id: string; state: string }
/** One wait that did not wake the computer: when, and why. */
/** `stateSince`: since when the relay had seen that state, when it said; `hold`: the relay held replacements then; `resumed`:
 * the provider accepted one of the wait's own resumes; `resumedBetween`: the relay says a resume was accepted after the wait
 * before this one ended and before this one began (something else woke it meanwhile). */
export interface MissRecord { at: number; reason: WakeVerdict["reason"]; retry: WakeVerdict["retry"]; newComputerHelps: boolean; state: string | null; stateSince?: number; hold?: true; resumed?: true; resumedBetween?: true }
interface ComputerRecord { owner: string; boxId: string; startedAt?: number; firstSeen: number; touched: number; misses: MissRecord[] }

export type WakeResult =
  | { ok: true; machine: Machine; woke: boolean }
  | { ok: false; verdict: WakeVerdict; detail: string; miss: WakeMiss | null; error?: unknown };

export interface CloudComputerLifecycleDeps {
  cfg(): AppConfig;
  log(line: string): void;
  /** Wakes the owner's computer within the budget: its sandbox object, or null; throws on a refusal. boat.readyBoat. */
  ready?(owner: string, budgetMs: number, signal?: AbortSignal): Promise<Machine | null>;
  /** Throws while a deletion of this computer is under way: nothing is sent to it then. boat.assertBoatNotDeleting. */
  fence?(boxId: string): void;
  /** The record of the last wait for this computer that did not wake it, if it ended at or after `since`. */
  missOf?(boxId: string, since: number): WakeMiss | null;
  /** The provider's own auto-stop deadline for this computer, when a read gave it. */
  deadline?(boxId: string): number | null;
  /** Sends the renewal; boat.boatFetch unless a test plays it. */
  renew?(boxId: string): Promise<Response>;
  file?: string;
  now?: () => number;
}

export function createCloudComputerLifecycle(deps: CloudComputerLifecycleDeps) {
  const now = deps.now ?? Date.now;
  const file = deps.file ?? join(DATA_DIR, "cloud-computer-lifecycle.json");
  const ready = deps.ready ?? ((owner: string, budgetMs: number, signal?: AbortSignal) => boat.readyBoat(deps.cfg(), owner, budgetMs, signal));
  const fence = deps.fence ?? boat.assertBoatNotDeleting;
  const missOf = deps.missOf ?? wakeMissOf;
  const deadlineFor = deps.deadline ?? deadlineOf;
  const renew = deps.renew ?? ((boxId: string) => boat.boatFetch(deps.cfg(), `/sandboxes/${boxId}`, {
    method: "PATCH", body: JSON.stringify({ ttlSeconds: LIFETIME_SECONDS }), signal: AbortSignal.timeout(20_000) }));
  const records = new Map<string, ComputerRecord>();
  const renewTried = new Map<string, number>();
  let renewUnsupported = false;

  try {
    if (existsSync(file)) {
      const saved = JSON.parse(readFileSync(file, "utf8"));
      for (const entry of Array.isArray(saved) ? saved : []) {
        if (typeof entry?.boxId !== "string" || typeof entry.owner !== "string" || typeof entry.firstSeen !== "number") continue;
        const misses = Array.isArray(entry.misses) ? entry.misses.filter((miss: any) => typeof miss?.at === "number" && typeof miss.reason === "string").slice(-MISSES_KEPT) : [];
        records.set(entry.boxId, { owner: entry.owner, boxId: entry.boxId, firstSeen: entry.firstSeen, touched: typeof entry.touched === "number" ? entry.touched : entry.firstSeen,
          ...(typeof entry.startedAt === "number" ? { startedAt: entry.startedAt } : {}), misses });
      }
    }
  } catch (error) {
    deps.log(`cloud computers: ${file} could not be read, so earlier wakes are not counted: ${error instanceof Error ? error.message : String(error)}`);
  }

  const save = () => {
    const kept = [...records.values()].filter((entry) => now() - entry.touched < RECORD_KEPT_MS).sort((a, b) => a.touched - b.touched).slice(-COMPUTERS_KEPT);
    records.clear();
    for (const entry of kept) records.set(entry.boxId, entry);
    try { writeFileAtomic(file, JSON.stringify(kept)); } catch (error) { deps.log(`cloud computers: ${file} could not be written: ${error instanceof Error ? error.message : String(error)}`); }
  };
  const recordOf = (owner: string, boxId: string): ComputerRecord => {
    let found = records.get(boxId);
    if (!found || found.owner !== owner) { found = { owner, boxId, firstSeen: now(), touched: now(), misses: [] }; records.set(boxId, found); }
    found.touched = now();
    return found;
  };

  /** It started (made here, or woken): its lifetime counts from now, and its waits that did not wake are over. */
  function started(owner: string, boxId: string): void {
    const entry = recordOf(owner, boxId);
    entry.startedAt = now();
    entry.misses = [];
    save();
  }

  /** It is up without a start of its own here: its waits that did not wake it are over, and its lifetime counts on. */
  function up(boxId: string): void {
    const entry = records.get(boxId);
    if (!entry?.misses.length) return;
    entry.misses = [];
    save();
  }

  /** Wakes `machine` (the owner's computer as last read) within `budgetMs`, or says why it did not wake. A wait `signal`
   * cut short is not kept: it did not see whether the computer would have woken. */
  async function wake(owner: string, machine: Machine, budgetMs: number, signal?: AbortSignal): Promise<WakeResult> {
    const since = Date.now(), asleep = SLEEPING.has(machine.state);
    let error: unknown, woken: Machine | null = null;
    try { woken = await ready(owner, budgetMs, signal); } catch (thrown) { error = thrown; }
    if (woken) {
      if (asleep || woken.id !== machine.id) started(owner, woken.id); else up(woken.id);
      return { ok: true, machine: woken, woke: asleep };
    }
    const miss = missOf(machine.id, since);
    const verdict = error !== undefined ? verdictOfAnswer(errorAnswer(error)) : verdictOfMiss(miss);
    if (!signal?.aborted) {
      const entry = recordOf(owner, machine.id);
      const before = entry.misses.at(-1), between = miss?.resumedBefore !== undefined && before !== undefined && miss.resumedBefore > before.at;
      entry.misses = [...entry.misses, { at: now(), reason: verdict.reason, retry: verdict.retry, newComputerHelps: verdict.newComputerHelps, state: miss?.state ?? null,
        ...(miss?.stateSince !== undefined ? { stateSince: miss.stateSince } : {}), ...(verdict.replace === "hold" ? { hold: true as const } : {}),
        ...(miss?.accepted ? { resumed: true as const } : {}), ...(between ? { resumedBetween: true as const } : {}) }].slice(-MISSES_KEPT);
      save();
    }
    const detail = `${describeVerdict(verdict)}: ${error !== undefined && !miss ? errorAnswer(error).message : describeWakeMiss(miss)}`;
    return { ok: false, verdict, detail, miss, ...(error !== undefined ? { error } : {}) };
  }

  /** The owner's computer was used now: its lifetime is renewed when its deadline is near. Never throws. */
  async function used(owner: string): Promise<void> {
    const boxId = boat.boatIdOf(owner);
    if (!boxId || renewUnsupported) return;
    try { fence(boxId); } catch { return; }
    const entry = records.get(boxId);
    // First seen running with no start recorded here: counted from now (it may stop once earlier than that, and wakes).
    if (!entry || entry.owner !== owner) { recordOf(owner, boxId); save(); }
    const at = now(), record = records.get(boxId)!;
    const until = deadlineFor(boxId) ?? (record.startedAt ?? record.firstSeen) + LIFETIME_SECONDS * 1000;
    if (until - at > RENEW_WITHIN_MS || at - (renewTried.get(boxId) ?? -Infinity) < RENEW_GAP_MS) return;
    renewTried.set(boxId, at);
    try {
      const answer = await renew(boxId);
      const body = await answer.json().catch(() => null) as { code?: unknown; error?: { code?: unknown } | string; sandbox?: unknown; box?: unknown } | null;
      if (answer.ok) {
        noteDeadline(body?.sandbox ?? body?.box ?? null);
        // Its lifetime counts from now; a renewal says nothing of whether it wakes, so its waits that did not are kept.
        const entry = recordOf(owner, boxId);
        entry.startedAt = now();
        save();
        deps.log(`cloud computer ${owner}: its lifetime was renewed for ${LIFETIME_SECONDS / 3600} hours`);
        return;
      }
      const code = typeof body?.error === "object" ? body.error?.code : body?.code ?? body?.error;
      if (answer.status === 400 && code === "invalid_name") {
        renewUnsupported = true;
        deps.log("cloud computers: the relay does not renew a computer's lifetime yet; each stops by itself at its deadline and wakes at its next use");
        return;
      }
      deps.log(`cloud computer ${owner}: its lifetime was not renewed (${answer.status}${typeof code === "string" ? ` ${code}` : ""})`);
    } catch (error) {
      deps.log(`cloud computer ${owner}: its lifetime was not renewed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    wake,
    started,
    up,
    used,
    /** The waits that did not wake this computer since it last woke, oldest first. */
    misses: (boxId: string): readonly MissRecord[] => records.get(boxId)?.misses ?? [],
    /** When each of this Cloud's other computers last did not wake. */
    othersMissedAt: (boxId: string): number[] => [...records.values()].filter((entry) => entry.boxId !== boxId && entry.misses.length).map((entry) => entry.misses.at(-1)!.at),
    /** Its record, for the operators and the tests. */
    record: (boxId: string): Readonly<ComputerRecord> | null => records.get(boxId) ?? null,
    /** It is no longer this owner's (replaced, deleted): its record goes. */
    forget(boxId: string): void { if (records.delete(boxId)) save(); },
  };
}
