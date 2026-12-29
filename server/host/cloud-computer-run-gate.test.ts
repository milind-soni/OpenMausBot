import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { RUN_COMPUTER_LINES, RUN_WAKE_PASSING_LIMITS, runWakeLimitedLine, type CloudComputerRecoveryState } from "../../shared/cloud-computer-recovery.ts";
import type { BoatAnswer } from "../boat-ready.ts";
import type { RecoveryVerdict } from "../boat-recovery.ts";
import type { WakeMiss } from "../boat-wake.ts";
import { createCloudComputerLifecycle } from "./cloud-computer-lifecycle.ts";
import { createRunComputerGate, RUN_COMPUTER_WAIT_MS } from "./cloud-computer-run-gate.ts";

/** A wait that read the computer asleep for its whole budget, resumes answered "not yet". */
const ASLEEP: WakeMiss = { boxId: "bx_23456789", began: 0, at: Date.now() + 60_000, state: "archived", stateMs: 150_000, resumes: 60, resume: { status: 409, code: "resume_in_progress" } };
/** The lifecycle's wake around a fake provider wake (`ready`), with what its wait saw (`miss`). */
const wakeWith = (ready: () => Promise<{ id: string; state: string } | null>, miss: WakeMiss | null = ASLEEP) =>
  createCloudComputerLifecycle({ cfg: () => ({}) as never, log: () => {}, ready: async () => ready(), missOf: () => miss,
    file: join(mkdtempSync(join(tmpdir(), "omb-gate-")), "cloud-computer-lifecycle.json") }).wake;

const RUN = { routineId: "routine-1", botId: "bot-1", target: "bot", runOn: "cloud" };

function harness(over: { state?: string; answers?: (wait: number) => boolean; wakes?: boolean; wakeThrows?: unknown; findThrows?: unknown; disk?: (boxId: string, signal?: AbortSignal) => Promise<number | null | void>; remember?: { load(): string[]; save(ids: string[]): void } } = {}) {
  let at = 0;
  const seen = { finds: 0, wakes: 0, waits: [] as boolean[], signals: [] as Array<AbortSignal | undefined>, used: 0 };
  const world = { verdict: null as RecoveryVerdict | null, verdictAt: 0, routine: "routine-1" as string | null, recovery: null as CloudComputerRecoveryState | null, machine: { id: "bx_23456789", state: over.state ?? "idle" } as { id: string; state: string } | null };
  const gate = createRunComputerGate({
    computerOf: () => "bot-1",
    find: async () => { seen.finds++; if (over.findThrows !== undefined) throw over.findThrows; return world.machine; },
    wake: wakeWith(async () => { seen.wakes++; if (over.wakeThrows !== undefined) throw over.wakeThrows; return over.wakes === false ? null : { id: "bx_23456789", state: "idle" }; }),
    awaitAnswer: async (_boxId, opts): Promise<BoatAnswer> => {
      seen.waits.push(opts.woke);
      seen.signals.push(opts.signal);
      if (over.answers?.(seen.waits.length) ?? true) return { ok: true, waitedMs: 0 };
      at += 90_000;
      return { ok: false, phase: "waking", waitedMs: 90_000 };
    },
    verdict: (_owner, since) => (world.verdict && world.verdictAt >= since ? world.verdict : null), recoveryState: () => world.recovery,
    used: () => { seen.used++; }, routineOf: () => world.routine, log: () => {}, now: () => at, ...(over.disk ? { disk: over.disk } : {}), ...(over.remember ? { remember: over.remember } : {}),
  });
  return { gate, seen, world, used: () => gate.callSettled("bot-1", "thread-1", true), now: () => at, advance: (ms: number) => { at += ms; } };
}

describe("an unattended run and its cloud computer", () => {
  it("wakes nothing for a routine that has not used the computer, or a run that is not a bot's", async () => {
    const h = harness();
    expect(h.gate.prepare(RUN)).toBeNull();
    h.used();
    expect(h.gate.prepare({ ...RUN, target: "room-goal" })).toBeNull();
    expect(h.seen.finds).toBe(0);
  });

  it("starts at once when the computer is awake and answers", async () => {
    const h = harness();
    h.used();
    await expect(h.gate.prepare(RUN)).resolves.toBeNull();
    expect(h.seen).toMatchObject({ wakes: 0, waits: [false], used: 1 });
  });

  it("makes room on the computer's disk once it answers, before the run starts", async () => {
    const order: string[] = [];
    let cleaned!: () => void;
    const h = harness({ disk: (boxId) => { order.push(`disk ${boxId}`); return new Promise<void>((resolve) => { cleaned = resolve; }); } });
    h.used();
    const starting = h.gate.prepare(RUN)!.then((reason) => { order.push(`start ${reason}`); });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(order).toEqual(["disk bx_23456789"]);
    cleaned();
    await starting;
    expect(order).toEqual(["disk bx_23456789", "start null"]);
  });

  it("holds a routine's first run after a restart too, and checks its disk, when an earlier server saw it use the computer", async () => {
    const saved: string[][] = [];
    let checked = 0;
    const before = harness({ remember: { load: () => [], save: (ids) => { saved.push(ids); } } });
    expect(before.gate.prepare(RUN)).toBeNull();
    before.used();
    before.used();
    expect(saved).toEqual([["routine-1"]]);

    const restarted = harness({ remember: { load: () => saved.at(-1)!, save: () => {} }, disk: async () => { checked++; } });
    await expect(restarted.gate.prepare(RUN)).resolves.toBeNull();
    expect(restarted.seen.waits).toEqual([false]);
    expect(checked).toBe(1);
    expect(restarted.gate.prepare({ ...RUN, routineId: "routine-never-used-it" })).toBeNull();
  });

  it("remembers a bounded number of routines, dropping the one that used the computer longest ago", async () => {
    let saved: string[] = [];
    const h = harness({ remember: { load: () => Array.from({ length: 500 }, (_unused, index) => `old-${index}`), save: (ids) => { saved = ids; } } });
    h.used();
    expect(saved).toHaveLength(500);
    expect(saved[0]).toBe("old-1");
    expect(saved.at(-1)).toBe("routine-1");
  });

  it("hands the disk step the run's own stop signal", async () => {
    const stop = new AbortController();
    let given: AbortSignal | undefined;
    const h = harness({ disk: async (_boxId, signal) => { given = signal; } });
    h.used();
    await h.gate.prepare(RUN, stop.signal);
    expect(given).toBe(stop.signal);
  });

  it("starts a run whose disk is still almost full, never skips it, and leaves a note on it once it has used the computer", async () => {
    const h = harness({ disk: async () => 97 });
    h.used();
    await expect(h.gate.prepare(RUN)).resolves.toBeNull();
    expect(h.gate.turnEnded("thread-other", true)).toBeNull();
    h.gate.callSettled("bot-1", "thread-1", true);
    expect(h.gate.turnEnded("thread-1", false)).toBe(RUN_COMPUTER_LINES.diskStillFull);
    expect(h.gate.turnEnded("thread-1", true)).toBeNull();

    await h.gate.prepare(RUN);
    h.gate.callSettled("bot-1", "thread-2", false);
    h.gate.callSettled("bot-1", "thread-2", true);
    h.gate.callSettled("bot-1", "thread-2", false);
    expect(h.gate.turnEnded("thread-2", true)).toBe(`${RUN_COMPUTER_LINES.diskStillFull} ${RUN_COMPUTER_LINES.lastCallUnanswered}`);
  });

  it("leaves no disk note on a run that started with room, or on the run after one that did not", async () => {
    let full: number | null = 97;
    const h = harness({ disk: async () => full });
    h.used();
    await h.gate.prepare(RUN);
    full = null;
    await h.gate.prepare(RUN);
    h.gate.callSettled("bot-1", "thread-1", true);
    expect(h.gate.turnEnded("thread-1", true)).toBeNull();
  });

  it("starts the run all the same when the disk cleanup fails, and never cleans a computer that did not answer", async () => {
    const failing = harness({ disk: async () => { throw new Error("df failed"); } });
    failing.used();
    await expect(failing.gate.prepare(RUN)).resolves.toBeNull();

    let asked = 0;
    const silent = harness({ answers: () => false, disk: async () => { asked++; } });
    silent.used();
    await expect(silent.gate.prepare(RUN)).resolves.toBe(RUN_COMPUTER_LINES.noAnswer);
    expect(asked).toBe(0);
  });

  it("wakes a sleeping computer and waits for its answer, however recently it answered", async () => {
    const h = harness({ state: "archived" });
    h.used();
    await expect(h.gate.prepare(RUN)).resolves.toBeNull();
    expect(h.seen).toMatchObject({ wakes: 1, waits: [true] });
  });

  it("leaves a bot with no computer yet to its turn", async () => {
    const h = harness();
    h.used();
    h.world.machine = null;
    await expect(h.gate.prepare(RUN)).resolves.toBeNull();
    expect(h.seen.waits).toEqual([]);
  });

  it("says so when the computer does not wake", async () => {
    const h = harness({ state: "archived", wakes: false });
    h.used();
    await expect(h.gate.prepare(RUN)).resolves.toBe(RUN_COMPUTER_LINES.noWake);
  });

  it("lets a run start when its computer cannot be looked up, unless it is a retry of a run whose computer did not wake", async () => {
    const unreachable = Object.assign(new Error("could not list cloud computers"), { status: 503, transient: true });
    const h = harness({ findThrows: unreachable });
    h.used();
    await expect(h.gate.prepare(RUN)).resolves.toBeNull();
    await expect(h.gate.prepare({ ...RUN, wakeRetries: 1 })).resolves.toBe(RUN_COMPUTER_LINES.noWake);
    // A run that started since its wake retries is an ordinary run again.
    await expect(h.gate.prepare({ ...RUN, wakeRetries: 1, startedAt: 1, retried: "restarted" })).resolves.toBeNull();
    expect(h.seen.wakes).toBe(0);
  });

  it("leaves a lookup the provider refused to the turn, even on a retry", async () => {
    const h = harness({ findThrows: Object.assign(new Error("boat.dev rejected the Boat API key"), { status: 503 }) });
    h.used();
    await expect(h.gate.prepare({ ...RUN, wakeRetries: 1 })).resolves.toBeNull();
  });

  it("tells a provider that refused the wake from one that did not answer: only the second is worth another try", async () => {
    const refusal = (status: number) => Object.assign(new Error("refused"), { boatStatus: status });
    for (const [thrown, line] of [
      [refusal(402), RUN_COMPUTER_LINES.wakeRefused], [refusal(403), RUN_COMPUTER_LINES.wakeRefused],
      [refusal(429), RUN_COMPUTER_LINES.noWake], [refusal(503), RUN_COMPUTER_LINES.noWake],
      [Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }), RUN_COMPUTER_LINES.noWake],
      [Object.assign(new Error("could not list cloud computers"), { status: 503, transient: true }), RUN_COMPUTER_LINES.noWake],
    ] as const) {
      const h = harness({ state: "archived", wakeThrows: thrown });
      h.used();
      await expect(h.gate.prepare(RUN)).resolves.toBe(line);
    }
  });

  it("keeps waiting while the recovery works on a silent computer, and starts once it answers", async () => {
    const h = harness({ answers: (wait) => wait >= 4 });
    h.used();
    await expect(h.gate.prepare(RUN)).resolves.toBeNull();
    expect(h.seen.waits).toEqual([false, true, true, true]);
    expect(h.seen.used).toBe(4);
  });

  it.each<[RecoveryVerdict, string]>([
    ["restart-failed", RUN_COMPUTER_LINES.afterRestart], ["person-busy", RUN_COMPUTER_LINES.personBusy],
    ["restart-limited", RUN_COMPUTER_LINES.restartLimited], ["shared", RUN_COMPUTER_LINES.shared],
  ])("ends with the reason once the recovery left the computer as it is (%s)", async (verdict, line) => {
    const h = harness({ answers: () => false });
    h.used();
    h.world.verdict = verdict;
    h.world.verdictAt = 1;
    await expect(h.gate.prepare(RUN)).resolves.toBe(line);
  });

  it("does not take a verdict from an earlier silence for this wait's", async () => {
    const h = harness({ answers: (wait) => wait >= 2 });
    h.used();
    h.world.verdict = "restart-failed";
    h.world.verdictAt = 500;
    h.advance(60_000);
    await expect(h.gate.prepare(RUN)).resolves.toBeNull();
    expect(h.seen.waits).toHaveLength(2);
  });

  it("reads the verdict once more when the recovery has ended, so a reason written a moment later is not missed", async () => {
    let reads = 0;
    const gate = createRunComputerGate({
      computerOf: () => "bot-1", find: async () => ({ id: "bx_23456789", state: "idle" }), wake: wakeWith(async () => null),
      awaitAnswer: async () => ({ ok: false, phase: "waking", waitedMs: 90_000 }),
      // Nothing at the first read; written by the time the state reads as ended.
      verdict: () => (++reads >= 2 ? "restart-failed" : null), recoveryState: () => "needs-person",
      used: () => {}, routineOf: () => "routine-1", log: () => {}, now: () => 0,
    });
    gate.callSettled("bot-1", "thread-1", true);
    await expect(gate.prepare(RUN)).resolves.toBe(RUN_COMPUTER_LINES.afterRestart);
  });

  it("stops waiting, and wakes nothing more, once the run it waits for is gone", async () => {
    const stop = new AbortController();
    const h = harness({ answers: () => { stop.abort(); return false; } });
    h.used();
    await expect(h.gate.prepare(RUN, stop.signal)).resolves.toBeNull();
    expect(h.seen.waits).toHaveLength(1);
    expect(h.seen.signals[0]).toBe(stop.signal);
    const gone = new AbortController();
    gone.abort();
    const asleep = harness({ state: "archived" });
    asleep.used();
    await asleep.gate.prepare(RUN, gone.signal);
    expect(asleep.seen.wakes).toBe(0);
  });

  it("gives up after twenty minutes whatever the recovery is doing", async () => {
    const h = harness({ answers: () => false });
    h.used();
    await expect(h.gate.prepare(RUN)).resolves.toBe(RUN_COMPUTER_LINES.noAnswer);
    expect(h.now()).toBeGreaterThanOrEqual(RUN_COMPUTER_WAIT_MS - 5_000);
    expect(h.now()).toBeLessThanOrEqual(RUN_COMPUTER_WAIT_MS + 90_000);
  });

  it("leaves a run that ended well as done, with a note, when its last computer call got no answer: it is not run again", () => {
    const h = harness();
    h.gate.callSettled("bot-1", "thread-1", false);
    expect(h.gate.turnEnded("thread-1", true)).toBe(RUN_COMPUTER_LINES.lastCallUnanswered);
    expect(h.gate.turnEnded("thread-1", true)).toBeNull();
    h.gate.callSettled("bot-1", "thread-1", false);
    h.gate.callSettled("bot-1", "thread-1", true);
    expect(h.gate.turnEnded("thread-1", true)).toBeNull();
  });

  it("says nothing for a turn that failed, which the scheduler starts once more as it does any failed run, or for a person's own turn", () => {
    const h = harness();
    h.gate.callSettled("bot-1", "thread-1", false);
    expect(h.gate.turnEnded("thread-1", false)).toBeNull();
    h.world.routine = null;
    h.gate.callSettled("bot-1", "thread-2", false);
    expect(h.gate.turnEnded("thread-2", true)).toBeNull();
  });
});

describe("a run whose cloud computer did not wake, by why", () => {
  const gateWith = (wake: ReturnType<typeof wakeWith>, lines: string[] = []) => {
    const gate = createRunComputerGate({
      computerOf: () => "bot-1", find: async () => ({ id: "bx_23456789", state: "archiving" }), wake,
      awaitAnswer: async (): Promise<BoatAnswer> => ({ ok: true, waitedMs: 0 }), verdict: () => null, recoveryState: () => null, used: () => {},
      routineOf: () => "routine-1", log: (line) => { lines.push(line); }, now: () => 0,
    });
    gate.callSettled("bot-1", "thread-1", true);
    return gate;
  };
  const refusal = (status: number, body: Record<string, unknown>) =>
    Object.assign(new Error(String(body.message ?? "refused")), { boatStatus: status, boatLimit: body, wakeAnswer: { status, ...body } });

  it("keeps the plain line for a computer that stayed stopping, and logs what the wait saw and why", async () => {
    const lines: string[] = [];
    const stuck: WakeMiss = { ...ASLEEP, state: "archiving", resumes: 1, takeBack: true };
    await expect(gateWith(wakeWith(async () => null, stuck), lines).prepare(RUN)).resolves.toBe(RUN_COMPUTER_LINES.noWake);
    expect(lines).toEqual([`routine routine-1: its cloud computer (bot-1) was not ready: ${RUN_COMPUTER_LINES.noWake} [still_stopping (retry later): the provider read it archiving for 150 s; 1 resume sent (one taken back while archiving), the last answered 409 resume_in_progress]`]);
  });

  it("says the plan's own limit, from a relay with typed reasons and from one without, and does not try again", async () => {
    const body = { code: "limit_reached", reason: "hours_used", plan: "Team", limit: 300, used: 300.2, resetsAt: "2027-01-01T00:00:00.000Z", message: "Your Team plan's 300 cloud computer hours for December are used up." };
    const line = runWakeLimitedLine("This Cloud's cloud computer hours for this month are used up; they reset on 1 January.");
    expect(line).toBe("The cloud computer did not wake, so this run did not start. This Cloud's cloud computer hours for this month are used up; they reset on 1 January.");
    await expect(gateWith(wakeWith(async () => { throw refusal(429, body); })).prepare(RUN)).resolves.toBe(line);
    await expect(gateWith(wakeWith(async () => { throw refusal(429, { ...body, wake: { reason: "plan_hours", retry: "later", newComputerHelps: false } }); })).prepare(RUN)).resolves.toBe(line);
    // The plan's computers all in use, or its use not checkable: said as that limit, and tried again (RUN_WAKE_PASSING_LIMITS).
    await expect(gateWith(wakeWith(async () => { throw refusal(429, { code: "limit_reached", reason: "at_once", plan: "Personal", limit: 1, used: 1 }); })).prepare(RUN)).resolves.toBe(RUN_WAKE_PASSING_LIMITS[0]);
    await expect(gateWith(wakeWith(async () => { throw refusal(503, { code: "usage_unavailable", reason: "usage_unavailable" }); })).prepare(RUN)).resolves.toBe(RUN_WAKE_PASSING_LIMITS[1]);
    // Starts made too often lift in minutes: the plain line, which is tried again.
    await expect(gateWith(wakeWith(async () => { throw refusal(429, { code: "limit_reached", reason: "too_many_starts", window: "minute" }); })).prepare(RUN)).resolves.toBe(RUN_COMPUTER_LINES.noWake);
  });

  it("says the plan's limit, and does not try again, when only the take-back's answer said it (no refusal ended the wait)", async () => {
    const limited: WakeMiss = { ...ASLEEP, state: "archiving", resumes: 1, takeBack: true, resume: { status: 429, code: "limit_reached", reason: "hours_used" } };
    await expect(gateWith(wakeWith(async () => null, limited)).prepare(RUN)).resolves.toBe(runWakeLimitedLine("This Cloud's cloud computer hours for this month are used up."));
  });

  it("says the provider refused a computer that cannot wake as it is, and lets the run's turn make a new one when it is gone", async () => {
    const cannot: WakeMiss = { ...ASLEEP, resumes: 4, resume: { status: 409, code: "resume_failed", cannotWake: true } };
    await expect(gateWith(wakeWith(async () => null, cannot)).prepare(RUN)).resolves.toBe(RUN_COMPUTER_LINES.wakeRefused);
    await expect(gateWith(wakeWith(async () => null, null)).prepare(RUN)).resolves.toBeNull();
  });
});

describe("a run whose cloud computer keeps not waking", () => {
  function replacing(over: { before?: boolean; after?: boolean; replacement?: { id: string; state: string } | null; ready?: () => Promise<{ id: string; state: string } | null> } = {}) {
    const lines: string[] = [], asked: string[] = [], waited: string[] = [], waitedAsWoken: boolean[] = [], signals: Array<AbortSignal | undefined> = [];
    let wakes = 0, replaced = false;
    const gate = createRunComputerGate({
      computerOf: () => "bot-1",
      find: async () => (replaced ? over.replacement === undefined ? { id: "bx_3456789a", state: "ready" } : over.replacement : { id: "bx_23456789", state: "archiving" }),
      wake: wakeWith(async () => { wakes++; return over.ready ? over.ready() : null; }),
      replaceIfStuck: async (owner, boxId, signal) => {
        asked.push(`${owner} ${boxId}`);
        signals.push(signal);
        const now = asked.length === 1 ? over.before === true : over.after === true;
        if (now) replaced = true;
        return { next: now, why: now ? "set aside for a new computer: it stayed down (still_stopping) 3 times in a row over 40 minutes" : "not replaced: it stayed down (still_stopping) 2 of the 3 times in a row before it is replaced" };
      },
      awaitAnswer: async (boxId, opts): Promise<BoatAnswer> => { waited.push(boxId); waitedAsWoken.push(opts.woke); return { ok: true, waitedMs: 0 }; },
      verdict: () => null, recoveryState: () => null, used: () => {}, routineOf: () => "routine-1", log: (line) => { lines.push(line); }, now: () => 0,
    });
    gate.callSettled("bot-1", "thread-1", true);
    return { gate, lines, asked, waited, waitedAsWoken, signals, wakes: () => wakes };
  }

  it("replaces one that already met the rule before waking it again, and the run goes on on the new computer", async () => {
    const h = replacing({ before: true });
    await expect(h.gate.prepare(RUN)).resolves.toBeNull();
    expect(h.wakes()).toBe(0);
    expect(h.waited).toEqual(["bx_3456789a"]);
    // Just made, it gets the patience of a computer just woken.
    expect(h.waitedAsWoken).toEqual([true]);
    expect(h.lines).toEqual(["routine routine-1: its cloud computer (bot-1) keeps not waking: set aside for a new computer: it stayed down (still_stopping) 3 times in a row over 40 minutes"]);
  });

  it("replaces one whose wait just now met the rule, and goes on on the new computer", async () => {
    const h = replacing({ after: true });
    await expect(h.gate.prepare(RUN)).resolves.toBeNull();
    expect(h.wakes()).toBe(1);
    expect(h.asked).toEqual(["bot-1 bx_23456789", "bot-1 bx_23456789"]);
    expect(h.waited).toEqual(["bx_3456789a"]);
  });

  it("asks for a replacement only while the run is still there: with its stop signal, and never once it was stopped during the wake", async () => {
    const running = new AbortController(), h = replacing();
    await h.gate.prepare(RUN, running.signal);
    expect(h.signals).toEqual([running.signal, running.signal]);

    const stop = new AbortController(), stopped = replacing({ after: true, ready: async () => { stop.abort(); return null; } });
    await expect(stopped.gate.prepare(RUN, stop.signal)).resolves.toBeNull();
    expect(stopped.asked).toEqual(["bot-1 bx_23456789"]);
    expect(stopped.waited).toEqual([]);
  });

  it("forgets the waits that did not wake a computer it finds up, so they are no part of a later streak", async () => {
    const lifecycle = createCloudComputerLifecycle({ cfg: () => ({}) as never, log: () => {}, ready: async () => null, missOf: () => ({ ...ASLEEP, state: "archiving", resumes: 1, takeBack: true }),
      file: join(mkdtempSync(join(tmpdir(), "omb-gate-")), "cloud-computer-lifecycle.json") });
    const machine = { id: "bx_23456789", state: "archiving" };
    const gate = createRunComputerGate({ computerOf: () => "bot-1", find: async () => machine, wake: lifecycle.wake, up: lifecycle.up, awaitAnswer: async (): Promise<BoatAnswer> => ({ ok: true, waitedMs: 0 }),
      verdict: () => null, recoveryState: () => null, used: () => {}, routineOf: () => "routine-1", log: () => {}, now: () => 0 });
    gate.callSettled("bot-1", "thread-1", true);
    await expect(gate.prepare(RUN)).resolves.toBe(RUN_COMPUTER_LINES.noWake);
    expect(lifecycle.misses(machine.id)).toHaveLength(1);
    machine.state = "ready";
    await expect(gate.prepare(RUN)).resolves.toBeNull();
    expect(lifecycle.misses(machine.id)).toEqual([]);
  });

  it("says why it was not replaced in the log line, and keeps the plain line for the run", async () => {
    const h = replacing();
    await expect(h.gate.prepare(RUN)).resolves.toBe(RUN_COMPUTER_LINES.noWake);
    expect(h.lines.at(-1)).toMatch(/was not ready: .*\[still_asleep \(retry later\): .*; not replaced: it stayed down \(still_stopping\) 2 of the 3 times in a row before it is replaced\]$/);
  });

  it("lets the run start on a computer that is gone even while the relay holds replacements: making one is no replacement", async () => {
    const asked: string[] = [];
    const gate = createRunComputerGate({
      computerOf: () => "bot-1", find: async () => ({ id: "bx_23456789", state: "archived" }),
      wake: wakeWith(async () => { throw Object.assign(new Error("That cloud computer does not exist."), { boatStatus: 404,
        wakeAnswer: { status: 404, code: "not_found", wake: { reason: "gone", retry: "never", newComputerHelps: true, replace: "hold" } } }); }),
      replaceIfStuck: async (owner, boxId) => { asked.push(`${owner} ${boxId}`); return { next: false, why: "not replaced" }; },
      awaitAnswer: async (): Promise<BoatAnswer> => ({ ok: true, waitedMs: 0 }), verdict: () => null, recoveryState: () => null, used: () => {},
      routineOf: () => "routine-1", log: () => {}, now: () => 0,
    });
    gate.callSettled("bot-1", "thread-1", true);
    await expect(gate.prepare(RUN)).resolves.toBeNull();
    // Asked once before the wake (nothing to replace yet); never after it, for a computer that is gone.
    expect(asked).toEqual(["bot-1 bx_23456789"]);
  });

  it("lets the run start, for its turn to make one, when the computer turned out to be gone", async () => {
    const h = replacing({ after: true, replacement: null });
    await expect(h.gate.prepare(RUN)).resolves.toBeNull();
    expect(h.waited).toEqual([]);
  });
});
