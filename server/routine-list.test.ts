// The routine list is asked for all day (about eighty places in the server), and it used to read every held run three
// times for every routine. These check that reading the runs once gives exactly the list it gave before, that the cost no
// longer grows with routines times runs (counted in run visits, never in milliseconds), and that the places which want
// one routine or one run ask for that one instead of the list.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { PLACE_EN } from "../shared/place-view.ts";
import type { VisibleSet } from "./bot-visibility.ts";
import type { HandoffView } from "./coordinator.ts";
import { moveItems, type MoveKindsDeps } from "./cloud-send-kinds.ts";
import { createBotAccessHost } from "./host/bot-access-gate.ts";
import { createTeamRoutines } from "./host/team-routines.ts";
import type { RequestAuth } from "./request-auth.ts";
import { createInternalThreadRoutes } from "./routes/internal-threads.ts";
import { routineHostWarning } from "./routine-execution.ts";
import { cloneRoutine, heldRoutineOf, routineOf, routinesWithHealth, routineWhereOf, routineWithHealth, runHeldById, runOf, runsByRoutine } from "./routine-list.ts";
import { noStartSpacing } from "./routine-no-start.ts";
import { outcomesNewestFirst } from "./routine-outcomes.ts";
import { weekRuns } from "./routine-recovery.ts";
import { RoutineManager, type Routine, type RoutineRun } from "./routines.ts";
import type { BotRecord, TaskRecord } from "./store.ts";

const DAY = 24 * 60 * 60_000;
const NOW = new Date(2026, 10, 20, 9, 0, 0).getTime();
const NO_START = PLACE_EN["place.view.ccNoStart.line"].replace("{bot}", "Scout");

/** The list as it was worked out before: every routine reads every held run. Kept word for word to be compared with. */
function listBefore(routines: readonly Routine[], runs: readonly RoutineRun[], now: () => number): Routine[] {
  return routines.map((routine) => {
    const outcomes = outcomesNewestFirst(runs, routine.id);
    const success = outcomes.findIndex(run => run.status === "completed");
    const failures = success < 0 ? outcomes.length : success;
    const { installedPackage: _installedPackage, ...visible } = cloneRoutine(routine);
    const warning = routineHostWarning(routine), week = weekRuns(runs, routine.id, now()), spaced = noStartSpacing(routine, runs);
    return { ...visible, ...(failures ? { failureStreak: failures } : {}), ...(spaced ? { noStartStreak: spaced.streak } : {}), ...(week ? { weekRuns: week } : {}), ...(warning ? { warning } : {}) };
  });
}

/** `listRuns().find(...)` as it was: every run sorted by when it was scheduled, newest first, and the first under the id. */
const runBefore = (runs: readonly RoutineRun[], id: string) => [...runs].sort((a, b) => b.scheduledFor - a.scheduledFor).find((run) => run.id === id);

/** A fixed sequence, so a failure repeats. */
function sequence(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return Math.floor((state / 4_294_967_296) * below);
  };
}

/** Routines and runs with what the health readings turn on: outcomes that end at the same moment, runs with no end,
 * skips that only count, failures to start a cloud computer in a row, runs older than a week, and runs of a routine that
 * is gone. Times fall on a coarse grid, so ties are common. */
function world(seed: number, sizes: { routines?: number; runs?: number } = {}) {
  const next = sequence(seed);
  const count = sizes.routines ?? 1 + next(12);
  const routines: Routine[] = [];
  for (let at = 0; at < count; at++) {
    const kind = next(4);
    routines.push({
      // Now and then two routines share an id, as a file edited by hand can leave them.
      id: at > 0 && next(8) === 0 ? routines[next(at)]!.id : `r${at}`,
      name: `Routine ${at}`,
      prompt: next(4) === 0 ? "Read C:\\Users\\ada\\notes.txt and /Users/ada/notes.txt, then report." : "Report.",
      target: "bot", botId: `bot${next(3)}`, runOn: "maus", enabled: next(5) !== 0,
      schedule: kind === 0 ? { type: "once", at: NOW + DAY } : kind === 1 ? { type: "daily", time: "09:00", weekdays: [1, 2, 3] }
        : kind === 2 ? { type: "interval", everyMinutes: 30, anchorAt: NOW } : { type: "limit_reset", engine: "claude", repeat: "once", at: NOW + DAY },
      durationMinutes: 15,
      ...(next(3) === 0 ? { attachments: [{ id: `a${at}`, name: "notes.txt", path: `/data/attachments/a${at}.txt` }] } : {}),
      ...(next(3) === 0 ? { installedPackage: { installId: `install${at}`, key: `k${at}`, parts: {} } } : {}),
      ...(next(4) === 0 ? { resultsThreadId: `results${at}` } : {}),
      nextRunAt: next(2) ? NOW + next(48) * 60 * 60_000 : null,
      createdAt: NOW - 30 * DAY,
      updatedAt: NOW - next(12) * DAY,
    } as unknown as Routine);
  }
  // Some routines fail to start their cloud computer most of the time, so runs of such failures in a row do happen.
  const flaky = new Set(routines.filter(() => next(3) === 0).map((routine) => routine.id));
  const ids = [...routines.map((routine) => routine.id), "gone-1", "gone-2"];
  const total = sizes.runs ?? next(140);
  const runs: RoutineRun[] = [];
  for (let at = 0; at < total; at++) {
    const routineId = ids[next(ids.length)]!;
    const status = flaky.has(routineId) && next(5) !== 0 ? "failed" : (["completed", "failed", "failed", "missed", "cancelled", "queued", "running", "waiting"] as const)[next(8)]!;
    const createdAt = NOW - next(40) * (DAY / 2);
    const ended = next(4);
    runs.push({
      // Now and then two runs share an id.
      id: at > 0 && next(25) === 0 ? runs[next(at)]!.id : `run${at}`,
      routineId, routineName: "Routine", target: "bot", botId: "bot0", runOn: "maus", manual: false,
      scheduledFor: NOW - next(30) * DAY,
      status, createdAt,
      ...(ended === 0 ? {} : ended === 1 ? { finishedAt: createdAt } : { finishedAt: createdAt + next(3) * (DAY / 2) }),
      ...(status === "failed" ? { error: flaky.has(routineId) || next(3) === 0 ? NO_START : `Failed at ${at % 3}` } : {}),
      ...(status === "missed" && next(2) ? { skipped: { count: 1 + next(4), ...(next(3) === 0 ? { told: true } : {}) } } : {}),
    } as unknown as RoutineRun);
  }
  return { routines, runs };
}

const SEEDS = Array.from({ length: 60 }, (_, at) => at + 1);

describe("the routine list from one pass over the runs, against the list it replaces", () => {
  it("is the same list, field by field and byte for byte, for routines and runs made at random", () => {
    const seen = { failureStreak: 0, noStartStreak: 0, weekRuns: 0, warning: 0, stamped: 0, plain: 0, shared: 0 };
    for (const seed of SEEDS) {
      const { routines, runs } = world(seed);
      const before = listBefore(routines, runs, () => NOW), after = routinesWithHealth(routines, runs, () => NOW);
      expect(after.length, `seed ${seed}`).toBe(before.length);
      for (const [at, was] of before.entries()) {
        const is = after[at]!, where = `seed ${seed}, routine ${at} (${routines[at]!.id})`;
        expect(is.failureStreak, where).toBe(was.failureStreak);
        expect(is.noStartStreak, where).toBe(was.noStartStreak);
        expect(is.weekRuns, where).toStrictEqual(was.weekRuns);
        expect(is.warning, where).toBe(was.warning);
        expect(is, where).toStrictEqual(was);
        expect(Object.keys(is), where).toEqual(Object.keys(was));
        // A copy, never the record as it is held, and never with its package stamp.
        expect(is, where).not.toBe(routines[at]);
        expect(is.schedule, where).not.toBe(routines[at]!.schedule);
        if (routines[at]!.attachments) expect(is.attachments, where).not.toBe(routines[at]!.attachments);
        expect("installedPackage" in is, where).toBe(false);
        for (const key of ["failureStreak", "noStartStreak", "weekRuns", "warning"] as const) if (was[key] !== undefined) seen[key] += 1;
        if (routines[at]!.installedPackage) seen.stamped += 1;
        if (Object.keys(was).every((key) => !["failureStreak", "noStartStreak", "weekRuns", "warning"].includes(key))) seen.plain += 1;
      }
      expect(JSON.stringify(after), `seed ${seed}`).toBe(JSON.stringify(before));
      if (new Set(routines.map((routine) => routine.id)).size < routines.length) seen.shared += 1;
    }
    // The comparison met every kind of answer, not only routines with nothing to say.
    for (const [kind, times] of Object.entries(seen)) expect(times, kind).toBeGreaterThan(5);
  });

  it("reads each routine's outcomes, week and spacing the same from its own runs as from all of them, ties included", () => {
    let ties = 0, skips = 0, endless = 0, orphans = 0, spaced = 0;
    for (const seed of SEEDS) {
      const { routines, runs } = world(seed);
      const own = runsByRoutine(runs);
      expect([...own.values()].flat().length).toBe(runs.length);
      for (const [id, group] of own) expect(group).toEqual(runs.filter((run) => run.routineId === id));
      for (const id of [...new Set(routines.map((routine) => routine.id)), "gone-1", "nobody"]) {
        const mine = own.get(id) ?? [], all = outcomesNewestFirst(runs, id), alone = outcomesNewestFirst(mine, id);
        expect(alone.length, `seed ${seed}, ${id}`).toBe(all.length);
        // The very same runs in the very same order: two outcomes that ended at one moment keep the order they had.
        for (const [at, run] of all.entries()) expect(alone[at], `seed ${seed}, ${id}, outcome ${at}`).toBe(run);
        for (let at = 1; at < all.length; at++) {
          const a = all[at - 1]!, b = all[at]!;
          if ((a.finishedAt ?? a.createdAt) === (b.finishedAt ?? b.createdAt) && a.createdAt === b.createdAt) ties += 1;
        }
        expect(weekRuns(mine, id, NOW), `seed ${seed}, ${id}`).toStrictEqual(weekRuns(runs, id, NOW));
        expect(outcomesNewestFirst(mine, id, all[0]?.id)).toEqual(outcomesNewestFirst(runs, id, all[0]?.id));
      }
      for (const routine of routines) {
        const mine = own.get(routine.id) ?? [], was = noStartSpacing(routine, runs), is = noStartSpacing(routine, mine);
        expect(is === null, `seed ${seed}, ${routine.id}`).toBe(was === null);
        if (was && is) { expect(is.last).toBe(was.last); expect(is).toStrictEqual(was); spaced += 1; }
      }
      skips += runs.filter((run) => run.skipped && run.skipped.told !== true).length;
      endless += runs.filter((run) => run.finishedAt === undefined && (run.status === "failed" || run.status === "completed")).length;
      orphans += runs.filter((run) => run.routineId.startsWith("gone")).length;
    }
    for (const [kind, times] of Object.entries({ ties, skips, endless, orphans, spaced })) expect(times, kind).toBeGreaterThan(20);
  });

  it("finds the run the sorted list had first under an id, without sorting, two runs under one id included", () => {
    let twice = 0;
    for (const seed of SEEDS) {
      const { runs } = world(seed);
      const ids = new Set(runs.map((run) => run.id));
      if (ids.size < runs.length) twice += 1;
      for (const id of [...ids, "no-such-run"]) expect(runHeldById(runs, id), `seed ${seed}, ${id}`).toBe(runBefore(runs, id));
    }
    expect(twice).toBeGreaterThan(5);
  });
});

const dirs: string[] = [];
const managers: RoutineManager[] = [];
afterAll(() => {
  for (const manager of managers) manager.close();
  // Best effort: a folder Windows still holds open is left for the system to clear.
  for (const dir of dirs) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* left */ } }
});

type Held = { routines: Routine[]; runs: RoutineRun[] };
/** A manager holding these routines and runs, with a clock that counts its readings. Never started, so nothing runs. */
function managerOf(held: Held) {
  const dir = mkdtempSync(join(tmpdir(), "omb-routine-list-"));
  dirs.push(dir);
  const clock = { read: 0 };
  const manager = new RoutineManager({
    file: join(dir, "routines.json"), now: () => { clock.read += 1; return NOW; }, botState: () => "ready",
    createTask: () => ({ threadId: "thread" }), startTurn: async () => {}, interruptTurn: async () => {},
  } as never);
  managers.push(manager);
  Object.assign(manager as unknown as Held, held);
  return { manager, clock };
}

describe("RoutineManager's list and its one-routine and one-run look-ups", () => {
  it("lists what it listed before, as copies without the package stamp, reading the clock once per routine", () => {
    for (const seed of [3, 11, 27, 42]) {
      const held = world(seed), { manager, clock } = managerOf(held);
      clock.read = 0;
      const listed = manager.listRoutines();
      expect(clock.read).toBe(held.routines.length);
      expect(listed).toStrictEqual(listBefore(held.routines, held.runs, () => NOW));
      expect(JSON.stringify(listed)).toBe(JSON.stringify(listBefore(held.routines, held.runs, () => NOW)));
      expect(listed.some((routine) => "installedPackage" in routine)).toBe(false);
      // Changing what was handed out changes nothing held.
      for (const routine of listed) { routine.name = "changed"; routine.enabled = !routine.enabled; (routine.schedule as { type: string }).type = "changed"; routine.attachments?.push({ id: "x", name: "x", path: "x" } as never); }
      expect(manager.listRoutines()).toStrictEqual(listBefore(held.routines, held.runs, () => NOW));
    }
  });

  it("gives one routine exactly as the list has it, by id or by a test, and the held record only to be read", () => {
    for (const seed of [5, 8, 13, 21, 34]) {
      const held = world(seed), { manager } = managerOf(held);
      const listed = manager.listRoutines();
      for (const id of [...held.routines.map((routine) => routine.id), "no-such-routine"]) {
        const was = listed.find((routine) => routine.id === id);
        expect(manager.routineById(id), `seed ${seed}, ${id}`).toStrictEqual(was);
        expect(JSON.stringify(manager.routineById(id))).toBe(JSON.stringify(was));
        expect(manager.routineHeld(id)).toBe(held.routines.find((routine) => routine.id === id));
        if (was) expect(manager.routineById(id)).not.toBe(manager.routineHeld(id));
        for (const bot of ["bot0", "bot1", "bot2"]) {
          expect(manager.routineWhere((routine) => routine.id === id && routine.botId === bot)).toStrictEqual(listed.find((routine) => routine.id === id && routine.botId === bot));
          expect(manager.routineWhere((routine) => routine.id === id && routine.botId !== bot)).toStrictEqual(listed.find((routine) => routine.id === id && routine.botId !== bot));
        }
        // What the held record says about itself is what the list's copy says: every field but the health and the stamp.
        const record = manager.routineHeld(id);
        if (record && was) for (const key of Object.keys(record) as Array<keyof Routine>) if (key !== "installedPackage") expect(was[key], `seed ${seed}, ${id}, ${key}`).toStrictEqual(record[key]);
      }
      expect(manager.routineWhere((routine) => routine.enabled && routine.schedule.type === "limit_reset")).toStrictEqual(listed.find((routine) => routine.enabled && routine.schedule.type === "limit_reset"));
    }
  });

  it("gives one run exactly as the list of runs has it, a copy", () => {
    for (const seed of [2, 9, 16, 50]) {
      const held = world(seed), { manager } = managerOf(held);
      const listed = manager.listRuns();
      for (const id of [...new Set(held.runs.map((run) => run.id)), "no-such-run"]) {
        const was = listed.find((run) => run.id === id);
        expect(manager.runById(id), `seed ${seed}, ${id}`).toStrictEqual(was);
        if (was) expect(held.runs).not.toContain(manager.runById(id));
      }
    }
  });

  it("gives the runs of some conversations exactly as the list of runs has them, copying no other run", () => {
    for (const seed of [2, 9, 16, 50]) {
      const runs = world(seed, { runs: 120 }).runs.map((run, at) => ({ ...run, ...(at % 3 ? {} : { sourceThreadId: `t${at % 7}` }), ...(at % 4 ? {} : { resultsThreadId: `t${at % 5}` }) }));
      const { watched, visits } = counted(runs), { manager } = managerOf({ routines: [], runs: watched });
      for (const asked of [["t1"], ["t2", "t5"], ["t0", "t1", "t2", "t3", "t4", "t5", "t6"], ["none"]]) {
        const wanted = manager.listRuns().filter((run) => asked.includes(run.sourceThreadId ?? "-") || asked.includes(run.resultsThreadId ?? "-"));
        visits.count = 0;
        expect(manager.runsOfThreads(new Set(asked))).toStrictEqual(wanted);
        expect(visits.count).toBe(wanted.length);
      }
    }
  });

  it("answers the same through the look-ups as through the list of a stand-in that has no look-ups", () => {
    const held = world(7), { manager } = managerOf(held);
    const standIn = { listRoutines: () => manager.listRoutines(), listRuns: () => manager.listRuns() };
    for (const id of [...held.routines.map((routine) => routine.id), "no-such-routine"]) {
      expect(routineOf(manager, id)).toStrictEqual(routineOf(standIn, id));
      expect(routineWhereOf(manager, (routine) => routine.id === id && routine.enabled)).toStrictEqual(routineWhereOf(standIn, (routine) => routine.id === id && routine.enabled));
      const record = heldRoutineOf(manager, id), copy = heldRoutineOf(standIn, id);
      expect(record === undefined).toBe(copy === undefined);
      if (record && copy) for (const key of ["id", "name", "botId", "groupId", "target", "runOn", "enabled", "prompt", "schedule", "sourceThreadId", "resultsThreadId", "modelSelection", "deliver"] as const) expect(copy[key]).toStrictEqual(record[key]);
      // The one field a copy words differently: a routine with no files says so with an empty list, the held record with none.
      if (record && copy) expect(copy.attachments).toStrictEqual(record.attachments ?? []);
    }
    for (const id of [...held.runs.map((run) => run.id), "no-such-run"]) expect(runOf(manager, id)).toStrictEqual(runOf(standIn, id));
    expect([routineOf(null, "r0"), routineWhereOf(undefined, () => true), heldRoutineOf(null, "r0"), runOf(null, "run0")]).toEqual([undefined, undefined, undefined, undefined]);
  });
});

/** The runs behind a counter of how often each is visited: every reading of a run begins by asking whose it is. */
function counted(runs: RoutineRun[]) {
  const visits = { count: 0 };
  const watched = runs.map((run) => new Proxy(run, { get: (target, key, receiver) => { if (key === "routineId") visits.count += 1; return Reflect.get(target, key, receiver); } }));
  return { watched, visits };
}

describe("what the routine list costs, in run visits (200 routines, 2,000 runs)", () => {
  const RUNS = 2_000;
  /** How many times the list visits a run for this many routines. */
  const visitsFor = (routines: number, list: (routines: Routine[], runs: RoutineRun[]) => unknown) => {
    const held = world(77, { routines, runs: RUNS }), { watched, visits } = counted(held.runs);
    list(held.routines, watched);
    return visits.count;
  };

  it("visits each run a few times in all, where every routine used to visit every run three times", () => {
    const before = visitsFor(200, (routines, runs) => listBefore(routines, runs, () => NOW));
    const after = visitsFor(200, (routines, runs) => routinesWithHealth(routines, runs, () => NOW));
    expect(before).toBeGreaterThanOrEqual(200 * RUNS * 3); // 1,200,000: the counter sees what the list did before
    expect(after).toBeLessThanOrEqual(5 * RUNS); // one pass to share the runs out, then each routine reads only its own
    // A tenth of the routines over the same runs costs about the same: the runs decide it, not the routines.
    const fewer = visitsFor(20, (routines, runs) => routinesWithHealth(routines, runs, () => NOW));
    expect(fewer).toBeGreaterThanOrEqual(RUNS);
    expect(after).toBeLessThanOrEqual(fewer * 1.5);
  });

  it("holds for the manager's own list, and one routine or one run costs no more than one routine's reading", () => {
    const held = world(77, { routines: 200, runs: RUNS }), { watched, visits } = counted(held.runs);
    const { manager } = managerOf({ routines: held.routines, runs: watched });
    const spent = (work: () => unknown) => { visits.count = 0; work(); return visits.count; };
    expect(spent(() => manager.listRoutines())).toBeLessThanOrEqual(5 * RUNS);
    expect(spent(() => manager.routineById("r150"))).toBeLessThanOrEqual(4 * RUNS);
    expect(spent(() => manager.routineWhere((routine) => routine.id === "r150" && routine.botId === "nobody"))).toBe(0);
    expect(spent(() => manager.routineHeld("r150"))).toBe(0);
    // One run by its id copies that run alone (a copy reads each field once), where the list copied all two thousand.
    expect(spent(() => manager.runById("run1500"))).toBeLessThanOrEqual(1);
    expect(spent(() => manager.listRuns())).toBeGreaterThanOrEqual(RUNS);
  });
});

/** A manager's stand-in that counts how often it is asked for either whole list, with the look-ups the real one has. */
function countingManager(held: Held) {
  const asked = { routines: 0, runs: 0 };
  const removed: string[] = [], updated: string[] = [];
  const manager = {
    listRoutines: () => { asked.routines += 1; return routinesWithHealth(held.routines, held.runs, () => NOW); },
    listRuns: () => { asked.runs += 1; return [...held.runs].sort((a, b) => b.scheduledFor - a.scheduledFor).map((run) => ({ ...run })); },
    routineHeld: (id: string) => held.routines.find((routine) => routine.id === id),
    routineById: (id: string) => manager.routineWhere((routine) => routine.id === id),
    routineWhere: (test: (routine: Readonly<Routine>) => boolean) => { const found = held.routines.find(test); return found && routineWithHealth(found, held.runs, () => NOW); },
    runById: (id: string) => { const run = runHeldById(held.runs, id); return run && { ...run }; },
    update: (id: string) => { updated.push(id); return null; },
    removeForBot: (_botId: string, id?: string) => { removed.push(id ?? ""); },
  };
  /** The same manager as a place saw it before: the two lists and nothing else to ask. */
  const listsOnly = { listRoutines: manager.listRoutines, listRuns: manager.listRuns, update: manager.update, removeForBot: manager.removeForBot };
  return { manager, listsOnly, asked, removed, updated };
}

describe("places that want one routine or one run no longer ask for the whole list each time", () => {
  const held = world(123, { routines: 200, runs: 2_000 });
  const ids = held.routines.map((routine) => routine.id);

  it("a member leaving a team: each routine handed on or deleted is looked up alone, with the same outcome", () => {
    const outcome = (routines: ReturnType<typeof countingManager>, which: "manager" | "listsOnly") => {
      const writers: Array<[string, string]> = [];
      const host = createTeamRoutines({
        team: true, privateTo: (threadId) => (threadId.endsWith("7") ? "p_left" : null), task: () => undefined, routines: () => routines[which] as never,
        authors: { forget: () => {}, wrote: (id, person) => { writers.push([id, person]); }, writer: () => undefined, remove: () => {}, persist: () => {} },
        withWriter: (_writer, work) => work(), tasks: () => [], openChat: () => undefined, threadRefusal: () => null,
      });
      for (const id of ids.slice(0, 100)) host.leaving.handRoutine(id, "p_left");
      for (const id of ids.slice(100)) host.leaving.deleteRoutine(id);
      const hidden = ids.map((id) => host.hiddenTrigger({ kind: "schedule", proposal: { routineId: id } }, "t-here"));
      return { writers, hidden, removed: routines.removed, updated: routines.updated };
    };
    const now = countingManager(held), was = countingManager(held);
    expect(outcome(now, "manager")).toEqual(outcome(was, "listsOnly"));
    expect(now.asked).toEqual({ routines: 0, runs: 0 });
    expect(was.asked.routines).toBeGreaterThanOrEqual(ids.length * 2); // what it cost before: the whole list per routine
  });

  it("a member's request that names a routine or a run: the access check looks up that one, with the same answer", () => {
    const visible = { member: true, filtersThreads: true, level: (botId: string) => (botId === "bot1" ? "view" : "chat") } as unknown as VisibleSet;
    const auth = { kind: "session", scopes: ["client"], session: { id: "s1", email: "bob@acme.test" } } as unknown as RequestAuth;
    const answers = (routines: ReturnType<typeof countingManager>, which: "manager" | "listsOnly") => {
      const host = createBotAccessHost({ visibleFor: () => visible, store: () => ({ bot: (id: string) => ({ name: id }), group: () => undefined }) as never,
        routines: () => routines[which] as never, threadOwner: () => undefined, routineWriter: () => undefined });
      const req = {} as never;
      return [
        ...ids.map((id) => host.accessRefusal(req, auth, "POST", `/api/routines/${id}/run`, visible)),
        ...held.runs.slice(0, 200).map((run) => host.accessRefusal(req, auth, "POST", `/api/routine-runs/${run.id}/cancel`, visible)),
      ];
    };
    const now = countingManager(held), was = countingManager(held);
    const refusals = answers(now, "manager");
    expect(refusals).toEqual(answers(was, "listsOnly"));
    expect(refusals.some((refusal) => refusal !== null)).toBe(true);
    expect(refusals.some((refusal) => refusal === null)).toBe(true);
    expect(now.asked).toEqual({ routines: 0, runs: 0 });
    expect(was.asked).toEqual({ routines: ids.length, runs: 200 });
  });

  it("what a move would carry: the runs are listed once for all the routines, with the same items", () => {
    const deps = (routines: ReturnType<typeof countingManager>) => ({
      dataDir: join(tmpdir(), "omb-routine-list-no-such-data"), routines: () => routines.manager, calls: () => null, webhooks: () => null, appEvents: () => null, claudeCodeSkills: () => [],
    }) as unknown as MoveKindsDeps;
    // Some finished runs came from a webhook: those never count among a routine's own.
    const mixed: Held = { routines: held.routines, runs: held.runs.map((run, at) => (at % 9 === 0 ? { ...run, triggerSource: "webhook" } as RoutineRun : run)) };
    const now = countingManager(mixed);
    const items = moveItems(deps(now), new Set(["bot0", "bot1", "bot2"])).filter((item) => item.kind === "routine");
    expect(items.length).toBe(ids.length);
    expect(now.asked).toEqual({ routines: 1, runs: 1 });
    // No routine goes: the runs are not listed at all, as before.
    const none = countingManager(mixed);
    expect(moveItems(deps(none), new Set(["no-such-bot"])).filter((item) => item.kind === "routine")).toEqual([]);
    expect(none.asked).toEqual({ routines: 1, runs: 0 });
    // Only finished runs that no webhook started tell a routine's runs apart: with every other run taken away, each item is the same.
    const counts = (run: RoutineRun) => ["completed", "failed", "missed", "cancelled"].includes(run.status) && run.triggerSource !== "webhook";
    expect(mixed.runs.filter((run) => !counts(run)).length).toBeGreaterThan(400);
    expect(mixed.runs.some((run) => run.triggerSource === "webhook" && run.status === "completed")).toBe(true);
    expect(moveItems(deps(countingManager({ routines: mixed.routines, runs: mixed.runs.filter(counts) })), new Set(["bot0", "bot1", "bot2"])).filter((item) => item.kind === "routine")).toEqual(items);
    // Each routine's runs as they were told apart before: its own finished runs, never a webhook's, by id.
    const finished = (id: string) => mixed.runs.filter((run) => run.routineId === id && ["completed", "failed", "missed", "cancelled"].includes(run.status) && run.triggerSource !== "webhook");
    const byRuns = new Map<string, string>();
    for (const [at, item] of items.entries()) {
      const key = JSON.stringify(finished(ids[at]!).map((run) => run.id).sort());
      expect(byRuns.get(key) ?? item.parts.runs, `routine ${ids[at]}`).toBe(item.parts.runs);
      byRuns.set(key, item.parts.runs!);
    }
    expect(new Set(byRuns.values()).size).toBe(byRuns.size);
  });

  it("list_threads: a queued thread's reason is given the gate made once for the list, not one that works it out per thread", async () => {
    const lead = { id: "bot-lead", name: "Lead", section: "Work" } as BotRecord;
    const tasks = Array.from({ length: 40 }, (_, at) => ({ threadId: `t-${at}`, title: `Thread ${at}`, createdAt: at }) as TaskRecord);
    const node = (threadId: string) => ({ id: `h-${threadId}`, rootId: "h", threadId, botId: lead.id, status: "queued" }) as HandoffView;
    let passes = 0;
    const named: boolean[] = [];
    const route = createInternalThreadRoutes({
      store: { bot: () => lead, bots: [lead], tasks: () => tasks } as never,
      coordinator: { requestedFrom: () => [], awaitingAnswer: () => false, activeDirect: () => false, releaseParkedIn: () => {},
        threadActivity: () => ({ awaitingAnswer: new Set(), activeDirect: new Set(), queued: new Map(tasks.map((task) => [task.threadId, new Map([[lead.id, node(task.threadId)]])])) }) } as never,
    roomFeedsBot: () => true,
      from: lead, fromThreadId: "t-0", ownsThread: () => true, mainThreadTasks: () => [],
      shown: () => { throw new Error("asked one thread at a time"); },
      shownIn: () => { passes += 1; return (id) => id !== "t-3"; },
      threadBusy: () => false, queuedThreadPosition: () => 1,
      queuedReason: (_node, showTitle) => { named.push(...["t-3", "t-4"].map((id) => showTitle!(id))); return "waiting"; }, readBody: async () => ({}),
    });
    let body: { threads: Array<{ threadId: string; waiting?: string }> } | undefined;
    await route({ res: {}, url: new URL("http://x/api/internal/threads"), path: "/api/internal/threads", method: "GET", json: (_res: unknown, _status: number, value: never) => { body = value; } } as never);
    expect(passes).toBe(1);
    expect(body!.threads.length).toBeGreaterThan(10);
    expect(body!.threads.every((thread) => thread.waiting === "waiting")).toBe(true);
    expect(named.length).toBe(body!.threads.length * 2);
    expect(new Set(named.map((answer, at) => `${at % 2}:${answer}`))).toEqual(new Set(["0:false", "1:true"]));
  });
});

describe("the server's own code", () => {
  const SERVER = fileURLToPath(new URL("./", import.meta.url));
  /** Every source file of the server that is not a test, by its path from server/ with forward slashes. */
  function sources(dir = SERVER, under = ""): Array<[string, string]> {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry): Array<[string, string]> => {
      const path = under ? `${under}/${entry.name}` : entry.name;
      if (entry.isDirectory()) return entry.name === "node_modules" || entry.name === "testing" ? [] : sources(join(dir, entry.name), path);
      return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".d.ts") ? [[path, readFileSync(join(dir, entry.name), "utf8")]] : [];
    });
  }
  /** The files whose loops and per-request paths were moved off the whole list, with the picks of one routine out of it
   * each still has: those run once for something a person did (a save, an approval), where the list costs one pass over
   * the runs. A number here may only go down: a place in these files that wants one routine asks for it (`routineById`,
   * `routineWhere`, `routineHeld`, or routine-list.ts's `routineOf`, `routineWhereOf`, `heldRoutineOf`), and one that
   * wants one run asks `runById` or `runOf`. */
  const PICKS_FROM_THE_LIST: Record<string, number> = {
    "index.ts": 5,
    "routine-requests.ts": 1,
    "host/proactive.ts": 1,
    "host/cloud-lending-turns.ts": 1,
    "cloud-home-settle.ts": 0,
    "cloud-send-kinds.ts": 0,
    "team-move-in.ts": 0,
    "org-library-releases.ts": 0,
    "host/team-routines.ts": 0,
    "host/visibility-host.ts": 0,
    "host/bot-access-gate.ts": 0,
    "host/private-records.ts": 0,
    "routes/internal-threads.ts": 0,
  };

  it("picks one routine out of the whole list no more than it did in the files moved off it, and one run in none of them", () => {
    const all = new Map(sources());
    for (const [path, allowed] of Object.entries(PICKS_FROM_THE_LIST)) {
      const text = all.get(path);
      expect(text, `server/${path} is read`).toBeDefined();
      expect(text!.match(/listRoutines\(\)\s*\??\.\s*(?:find|some)\(/g)?.length ?? 0, `${path} picks from listRoutines()`).toBeLessThanOrEqual(allowed);
      expect(/listRuns\(\)\s*\??\.\s*find\(/.test(text!), `${path} picks from listRuns()`).toBe(false);
    }
  });
});
