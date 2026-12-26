// A Cloud home's routines on an AI that is signed out or at its limit, with no backup: counted in runs started (each one
// wakes the Cloud and starts an engine to be refused), on the real scheduler, limit clock and takeover, on a fake clock.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import type { ModelSelection } from "../../shared/wire.ts";
import type { AtomicWriteOptions } from "../atomic.ts";
import { LimitResetClock } from "../limit-resets.ts";
import { RoutineManager, type RoutineInput, type RoutineRun } from "../routines.ts";
import type { BotRecord } from "../store.ts";
import { createLimitTakeover, type TakeoverEngine } from "./limit-takeover.ts";
import { createRefusingAi } from "./routine-refusing-ai.ts";

// A simulated week saves the run list hundreds of times; these tests count scheduling decisions, not durability.
vi.mock("../atomic.ts", async (importOriginal) => {
  const atomic = await importOriginal<typeof import("../atomic.ts")>();
  class OwnedFile extends atomic.OwnedFile {
    constructor(path: string, options: AtomicWriteOptions = {}) { super(path, { ...options, durable: false }); }
  }
  return { ...atomic, OwnedFile };
});
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const appendFileSync = ((path, data, options) =>
    fs.appendFileSync(path, data, typeof options === "object" && options !== null ? { ...options, flush: false } : options)) as typeof fs.appendFileSync;
  return { ...fs, appendFileSync, default: { ...fs, appendFileSync } };
});

type RoutineScheduleInput = RoutineInput["schedule"];
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const START = Date.parse("2026-12-14T08:00:00Z");
const SIGNED_OUT = "Not logged in · Please run /login";
const AT_LIMIT = "You've hit your session limit";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const on = (instanceId: string, model: string): ModelSelection => ({ instanceId, model });
const engine = (instanceId: string, driverKind: string, model: string): TakeoverEngine => ({
  instanceId, driverKind, models: { default: model, options: [{ id: model, label: model }] },
  // The status check still says signed in: the login only turns out refused when a turn uses it.
  snapshot: { state: "available", authenticated: true },
  capabilities: { agentsMcp: true, customMcp: true, composioMcp: true } as unknown as TakeoverEngine["capabilities"],
});

const every = (everyMinutes: number): RoutineScheduleInput => ({ type: "interval", everyMinutes, anchorAt: START });

/** `cloud: false`: a computer that is not a Cloud home, where nothing says what refuses a run. */
function world(options: { cloud?: boolean; own?: boolean; botIds?: string[]; schedules?: RoutineScheduleInput[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-refusing-ai-"));
  dirs.push(dir);
  let now = START, task = 0;
  const bots = new Map(["maus-1", "maus-2"].map((id) => [id, { id, name: id, modelSelection: on(id === "maus-1" ? "claude" : "codex", id === "maus-1" ? "opus" : "gpt") } as unknown as BotRecord]));
  const backups: ModelSelection[] = [];
  const started: Array<{ at: number; botId: string }> = [], told: unknown[] = [];
  const make = () => {
    const clock = new LimitResetClock({ file: join(dir, "limit-holds.json"), accounts: () => [], loadUsage: async () => ({ fetchedAt: new Date(now).toISOString(), providers: [] }), now: () => now });
    const takeover = createLimitTakeover({
      file: join(dir, "limit-notices.json"), holdsFile: join(dir, "limit-takeover-holds.json"), now: () => now, configs: () => ({}), context: {},
      engines: () => [engine("claude", "claudeAgent", "opus"), engine("codex", "codex", "gpt")],
      blockedUntil: (id, model) => clock.blockedUntil(id, model), resetAt: (id, model) => clock.resetAt(id, model), holdScope: (id, model) => clock.holdScope(id, model),
      chosen: () => backups, engineName: (id) => id, tell: () => {}, record: () => {},
    });
    const manager = new RoutineManager({
      file: join(dir, "routines.json"), now: () => now, botState: () => "ready",
      createTask: () => ({ threadId: `thread-${++task}` }),
      startTurn: async (botId) => { started.push({ at: now, botId }); },
      onRunFailed: (_run, alert) => { if (alert !== null) told.push(alert); },
      limitBackup: (botId, scope) => takeover.routineBackup(bots.get(botId)!, scope, { ownSubscription: false, startupRecovery: false }),
      ...(options.cloud === false ? {} : { refusingAi: createRefusingAi({ takeover: () => takeover, bot: (id) => bots.get(id), runModel: (routine) => routine.modelSelection, startupRecovery: () => false, ownSubscription: () => options.own === true }) }),
    });
    return { clock, takeover, manager };
  };
  let parts = make();
  const [routine] = (options.schedules ?? [every(60)]).map((schedule, index) =>
    parts.manager.create({ name: `Inbox brief ${index + 1}`, prompt: "Read the inbox", botId: "maus-1", ...(options.botIds ? { botIds: options.botIds } : {}), schedule }));
  /** What the server's bus does with a turn's end: the routines hear it first, then the limit clock and the takeover. */
  const heard = (botId: string, event: RuntimeEvent) => {
    const { instanceId, model } = bots.get(botId)!.modelSelection;
    parts.clock.noteRuntimeEvent(instanceId, event);
    parts.takeover.noteRuntimeEvent(botId, { instanceId, model }, event);
  };
  const event = (threadId: string, rest: object) => ({ eventId: `e-${++task}`, provider: "claudeAgent", threadId, createdAt: new Date(now).toISOString(), ...rest }) as unknown as RuntimeEvent;
  const w = {
    started, told, bots, backups,
    get parts() { return parts; },
    get now() { return now; },
    starts: (from = START, to = Infinity) => started.filter((run) => run.at >= from && run.at < to).map((run) => (run.at - START) / HOUR),
    /** A scheduler pass every five minutes up to `to`; `settle` ends each run the pass before left working. */
    passTo: async (to: number, settle: (run: RoutineRun) => void) => {
      while (now < to) {
        now += 5 * MINUTE;
        for (const run of parts.manager.listRuns().filter((one) => one.status === "running")) settle(run);
        await parts.manager.tick();
      }
    },
    signedOut: (run: RoutineRun) => {
      parts.manager.failThread(run.threadId!, SIGNED_OUT, { stopReason: "auth_required" });
      heard(run.botId, event(run.threadId!, { type: "turn.completed", ok: false, stopReason: "auth_required" }));
    },
    atLimit: (resetsAt?: number) => (run: RoutineRun) => {
      const limit = { limit: "engine" as const, ...(resetsAt ? { limitResetsAt: resetsAt } : {}) };
      parts.manager.failThread(run.threadId!, AT_LIMIT, limit);
      heard(run.botId, event(run.threadId!, { type: "runtime.error", message: AT_LIMIT, ...limit }));
    },
    works: (run: Pick<RoutineRun, "botId" | "threadId">) => {
      const done = event(run.threadId!, { type: "turn.completed", ok: true });
      parts.manager.handleRuntimeEvent(done);
      heard(run.botId, done);
    },
    restart: () => { parts.manager.close(); parts = make(); },
    routine: () => parts.manager.listRoutines().find((one) => one.id === routine!.id)!,
    runs: () => parts.manager.listRuns(),
  };
  return w;
}

describe("an hourly routine on a signed-out AI with no backup", () => {
  it("starts 36 runs in a week instead of 168, stays on, counts every one it skipped, and tells the owner once", async () => {
    const w = world();
    await w.passTo(START + 7 * DAY, w.signedOut);
    expect(w.starts(START, START + 13 * HOUR)).toEqual([1, 2, 3, 5, 10]);
    expect(w.started).toHaveLength(36);
    const skipped = w.runs().filter((run) => run.skipped);
    expect(skipped.reduce((sum, run) => sum + run.skipped!.count, 0) + w.started.length).toBe(168);
    expect(skipped.every((run) => run.error!.includes("because its last runs failed, so its next tries are spaced out"))).toBe(true);
    expect(w.routine()).toMatchObject({ enabled: true });
    expect(w.told).toHaveLength(1);
  });

  it("starts one every four hours of a routine that runs every five minutes: 44 in a week instead of 2,016", async () => {
    const w = world({ schedules: [every(5)] });
    await w.passTo(START + 7 * DAY, w.signedOut);
    expect(w.starts(START, START + 10 * HOUR).map((hour) => Math.round(hour * 60))).toEqual([5, 10, 15, 80, 325, 570]);
    expect(w.started).toHaveLength(44);
    expect(w.told).toHaveLength(1);
  });

  it("runs at every hour again from the first one after the sign-in, a restart in between included", async () => {
    const w = world();
    await w.passTo(START + 11 * HOUR + 30 * MINUTE, w.signedOut);
    expect(w.starts()).toEqual([1, 2, 3, 5, 10]);
    w.restart();
    expect(w.parts.manager.nextDueAt()).toBe(START + 15 * HOUR);
    w.parts.takeover.signedIn("claude");
    expect(w.parts.manager.nextDueAt()).toBe(START + 12 * HOUR);
    w.restart();
    await w.passTo(START + 15 * HOUR, w.works);
    expect(w.starts(START + 11 * HOUR)).toEqual([12, 13, 14, 15]);
  });

  it("goes back to every hour once any turn on that AI works", async () => {
    const w = world();
    await w.passTo(START + 11 * HOUR + 30 * MINUTE, w.signedOut);
    w.works({ botId: "maus-1", threadId: "a-chat" });
    await w.passTo(START + 13 * HOUR, w.works);
    expect(w.starts(START + 11 * HOUR)).toEqual([12, 13]);
  });

  it("runs at the next hour once the bot has another AI, or a backup to take over", async () => {
    for (const change of ["model", "backup"] as const) {
      const w = world();
      await w.passTo(START + 11 * HOUR + 30 * MINUTE, w.signedOut);
      if (change === "model") w.bots.get("maus-1")!.modelSelection = on("codex", "gpt");
      else w.backups.push(on("codex", "gpt"));
      await w.passTo(START + 12 * HOUR, w.works);
      expect(w.starts(START + 11 * HOUR), change).toEqual([12]);
    }
  });

  it("holds back only the bot whose AI refuses, of the several it runs for", async () => {
    const w = world({ botIds: ["maus-1", "maus-2"] });
    await w.passTo(START + 12 * HOUR, (run) => run.botId === "maus-1" ? w.signedOut(run) : w.works(run));
    const at = (botId: string) => w.started.filter((run) => run.botId === botId).map((run) => (run.at - START) / HOUR);
    expect(at("maus-1")).toEqual([1, 2, 3, 5, 10]);
    expect(at("maus-2")).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it("is not held back where nothing is known to refuse it: not a Cloud home, or an account each person signs in to", async () => {
    for (const options of [{ cloud: false }, { own: true }]) {
      const w = world(options);
      await w.passTo(START + 12 * HOUR, w.signedOut);
      expect(w.starts()).toHaveLength(12);
    }
  });
});

describe("an hourly routine on an AI at its usage limit with no backup", () => {
  it("runs at the first hour after the reset the limit named, however long the spacing would have been", async () => {
    const w = world(), resetsAt = START + 6 * HOUR + 10 * MINUTE;
    await w.passTo(START + 6 * HOUR, w.atLimit(resetsAt));
    // The run at 5 begins the four-hour spacing; the reset at 6:10 ends it.
    expect(w.starts()).toEqual([1, 2, 3, 5]);
    expect(w.parts.manager.nextDueAt()).toBe(START + 7 * HOUR);
    await w.passTo(START + 9 * HOUR, w.works);
    expect(w.starts(START + 6 * HOUR)).toEqual([7, 8, 9]);
  });

  it("is spaced out until a weekly limit days away, then runs every hour", async () => {
    const w = world(), resetsAt = START + 6 * DAY - 30 * MINUTE;
    await w.passTo(START + 6 * DAY - 5 * MINUTE, w.atLimit(resetsAt));
    expect(w.started).toHaveLength(31);
    await w.passTo(START + 6 * DAY + 2 * HOUR, w.works);
    expect(w.starts(START + 6 * DAY - 5 * MINUTE)).toEqual([144, 145, 146]);
  });

  it("starts 240 runs in a week for six routines of one bot instead of 2,016", async () => {
    const w = world({ schedules: Array.from({ length: 6 }, () => every(30)) });
    await w.passTo(START + 7 * DAY, w.atLimit(START + 8 * DAY));
    expect(w.started).toHaveLength(240);
    expect(w.told).toHaveLength(1);
  });

  it("still starts the day's last run, which waits for the reset that evening and then works", async () => {
    // Every hour from 9 to 17: the reset at 20 comes before no other run that could do the work that day.
    const w = world({ schedules: [{ type: "cron", expression: "0 9-17 * * *", timeZone: "UTC" }] }), at = (hour: number) => START + (hour - 8) * HOUR;
    await w.passTo(at(17) + 5 * MINUTE, w.atLimit(at(20)));
    expect(w.starts().map((hour) => hour + 8)).toContain(17);
    expect(w.parts.manager.nextDueAt()).toBe(at(20) + MINUTE);
    await w.passTo(at(21), w.works);
    expect(w.started.at(-1)!.at).toBe(at(20) + 5 * MINUTE);
    expect(w.runs()[0]).toMatchObject({ status: "completed", retried: "usage_limit" });
  });

  it("is tried again within the hour the hold is kept when the limit named no reset", async () => {
    const w = world();
    await w.passTo(START + 12 * HOUR, w.atLimit());
    expect(w.starts()).toEqual([1, 2, 3, 5, 7, 9, 11]);
  });
});
