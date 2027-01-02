// A run whose bot put a card in its chat (connect an app, sign in, a password) and ended its turn waits for the person,
// not for teammates.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ROUTINE_HANDOFF_WAIT, ROUTINE_PERSON_WAIT } from "../shared/routines.ts";
import { routineRunNeedsReview } from "./automation-reports.ts";
import { CHECK_BOOT_HOLD_MS } from "./routine-check-pacing.ts";
import { ROUTINE_SUPERSEDED } from "./routine-execution.ts";
import { RoutineManager, type RoutineCheckResult, type RoutineInput, type RoutineManagerOptions, type RoutineRun } from "./routines.ts";

const MINUTE = 60_000;
const START = new Date(2026, 9, 22, 9, 0, 0).getTime();
const UNANSWERED = { status: "failed", error: "Stopped: nobody answered in its chat, and the next run was waiting", errorCode: "routines.server.unanswered" };
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function harness() {
  const dir = mkdtempSync(join(tmpdir(), "omb-person-wait-"));
  dirs.push(dir);
  const file = join(dir, "routines.json");
  let now = START, thread = 0;
  /** The conversations whose work the runtime will resume, and those of them with a card the person has not answered. */
  const open = new Set<string>(), cards = new Set<string>(), teammates = new Set<string>();
  const started: string[] = [], interrupted: string[] = [], settled: RoutineRun[] = [];
  /** The failed runs the person is told of. */
  const told: RoutineRun[] = [];
  const answers: RoutineCheckResult[] = [], holds: Array<string | undefined> = [];
  let givesBack = false;
  const options: RoutineManagerOptions = {
    file, now: () => now, botState: () => "ready", goalState: () => "ready",
    createTask: () => ({ threadId: `thread-${++thread}` }), createGoalTask: () => ({ threadId: `thread-${++thread}` }),
    startTurn: async (_botId, threadId) => { started.push(threadId); }, startGoal: async (_groupId, threadId) => { started.push(threadId); },
    interruptTurn: async (_botId, threadId) => { interrupted.push(threadId); },
    onRunFailed: (run, alert) => { if (alert !== null) told.push(run); },
    hasPendingDelegations: (threadId) => open.has(threadId), waitsOnPerson: (threadId) => cards.has(threadId), handedOffWorkLive: (threadId) => teammates.has(threadId),
    checks: {
      check: async (_routine, context) => { holds.push(context.hold); return context.hold ? {} : answers.shift() ?? {}; },
      release: () => {},
      settled: (run) => {
        settled.push(run);
        if (givesBack && run.status !== "completed") answers.push({ run: { prompt: run.prompt!, key: run.checkKey! } });
      },
    },
  };
  let manager = new RoutineManager(options);
  const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); };
  const at = async (minutes: number) => { now = START + minutes * MINUTE; await manager.tick(); await settle(); };
  const turn = (type: "turn.started" | "turn.completed", threadId: string) => manager.handleRuntimeEvent({
    eventId: `${type}-${threadId}-${now}`, provider: "fake", threadId, createdAt: new Date(now).toISOString(), type, ...(type === "turn.completed" ? { ok: true } : {}),
  } as Parameters<RoutineManager["handleRuntimeEvent"]>[0]);
  return {
    get manager() { return manager; }, options, started, interrupted, told, settled, answers, holds, at, turn, settle, cards, teammates, open,
    create: (extra: Partial<RoutineInput> = {}) => manager.create({ name: "Inbox brief", prompt: "Summarise the inbox", botId: "scout", schedule: { type: "interval", everyMinutes: 60, anchorAt: START + 60 * MINUTE }, ...extra }),
    setMinute: (minute: number) => { now = START + minute * MINUTE; },
    /** The checks hand out again what a run did not finish. */
    giveBack: () => { givesBack = true; },
    /** Its bot asks with a card and ends its turn. */
    asks: (threadId: string) => { open.add(threadId); cards.add(threadId); turn("turn.completed", threadId); },
    handsOn: (threadId: string) => { open.add(threadId); teammates.add(threadId); turn("turn.completed", threadId); },
    answered: (threadId: string) => { open.delete(threadId); cards.delete(threadId); teammates.delete(threadId); },
    restart: () => { manager = new RoutineManager(options); },
    runs: () => manager.listRuns().filter((run) => run.status !== "missed").reverse(),
    saved: () => JSON.parse(readFileSync(file, "utf8")).runs as RoutineRun[],
  };
}

describe("a run whose bot waits for the person to answer a card", () => {
  it("says that it waits for the person, and puts its chat under To review", async () => {
    const h = harness();
    h.create();
    await h.at(60);
    h.asks("thread-1");
    expect(h.runs()).toEqual([expect.objectContaining({ status: "waiting", attention: ROUTINE_PERSON_WAIT })]);
    expect(routineRunNeedsReview(h.runs()[0]!)).toBe(true);
  });

  it("still says that it waits for teammates while only they have work of it", async () => {
    const h = harness();
    h.create();
    await h.at(60);
    h.handsOn("thread-1");
    expect(h.runs()).toEqual([expect.objectContaining({ status: "waiting", attention: ROUTINE_HANDOFF_WAIT })]);
    expect(routineRunNeedsReview(h.runs()[0]!)).toBe(false);
  });

  it.each(["this", "an older"])("says so after a restart too, and keeps since when it waits, when %s version saved it", async (version) => {
    const h = harness();
    h.create();
    await h.at(60);
    if (version === "this") h.asks("thread-1");
    else {
      h.handsOn("thread-1");
      h.cards.add("thread-1");
    }
    h.setMinute(70);
    h.restart();
    expect(h.runs()).toEqual([expect.objectContaining({ status: "waiting", attention: ROUTINE_PERSON_WAIT, waitingSince: START + 60 * MINUTE })]);
  });

  it("completes when nothing of it is open any more", async () => {
    const h = harness();
    h.create();
    await h.at(60);
    h.asks("thread-1");
    h.turn("turn.started", "thread-1");
    h.open.delete("thread-1");
    h.turn("turn.completed", "thread-1");
    expect(h.runs()).toEqual([expect.objectContaining({ status: "completed" })]);
    expect(h.runs()[0]!.attention).toBeUndefined();
  });

  it("completes when the person answered the card in words, so that no work of its own goes on", async () => {
    const h = harness();
    let live = true;
    h.options.turnLive = () => live;
    h.create({ schedule: { type: "interval", everyMinutes: 600, anchorAt: START + 60 * MINUTE } });
    await h.at(60);
    h.asks("thread-1");
    h.answered("thread-1");
    await h.at(61);
    expect(h.runs()[0]).toMatchObject({ status: "waiting" });
    live = false;
    await h.at(62);
    expect(h.runs()[0]).toMatchObject({ status: "completed" });
    expect(h.runs()[0]!.attention).toBeUndefined();
    expect(h.told).toEqual([]);
  });

  it.each(["card", "hand-off"] as const)("completes a room message once its %s is settled", async (waits) => {
    const h = harness();
    const routine = h.create({ target: "room-message", groupId: "room-1" });
    const run = h.manager.runNow(routine.id)!;
    await h.at(0);
    h.open.add("thread-1");
    if (waits === "card") h.cards.add("thread-1");
    expect(h.manager.finishRoomMessageRun(run.id)).toMatchObject({ status: "waiting", attention: waits === "card" ? ROUTINE_PERSON_WAIT : ROUTINE_HANDOFF_WAIT });
    h.turn("turn.completed", "thread-1");
    expect(h.runs()[0]).toMatchObject({ status: "waiting" });
    h.answered("thread-1");
    h.turn("turn.completed", "thread-1");
    expect(h.runs()[0]).toMatchObject({ status: "completed" });
    expect(h.runs()[0]!.attention).toBeUndefined();
  });

  it("does not use up the run limit of its automation while it waits, and does with its work after", async () => {
    const h = harness();
    h.create({ timeoutMinutes: 10 });
    await h.at(60);
    h.setMinute(61);
    h.asks("thread-1");
    await h.at(85);
    expect(h.runs()).toEqual([expect.objectContaining({ status: "waiting" })]);
    h.restart();
    h.setMinute(86);
    h.turn("turn.started", "thread-1");
    expect(h.runs()[0]).toMatchObject({ status: "running", waitedMs: 25 * MINUTE });
    await h.at(94);
    expect(h.runs()[0]).toMatchObject({ status: "running" });
    await h.at(95);
    expect(h.runs()[0]).toMatchObject({ status: "failed", error: "Stopped after reaching the 10-minute run limit" });
  });

  it("uses up the run limit while it waits for teammates", async () => {
    const h = harness();
    h.create({ timeoutMinutes: 10 });
    await h.at(60);
    h.handsOn("thread-1");
    await h.at(70);
    expect(h.runs()[0]).toMatchObject({ status: "failed", error: "Stopped after reaching the 10-minute run limit" });
  });
});

describe("the runs after one that waits for an answer nobody gives", () => {
  it("start, on a schedule", async () => {
    const h = harness();
    h.create();
    await h.at(60);
    h.asks("thread-1");
    await h.at(120);
    expect(h.runs()).toEqual([
      expect.objectContaining({ threadId: "thread-1", status: "cancelled", error: ROUTINE_SUPERSEDED }),
      expect.objectContaining({ threadId: "thread-2", status: "running" }),
    ]);
    expect(h.told).toEqual([]);
  });

  const checked = { checks: ["mail" as const], schedule: { type: "interval" as const, everyMinutes: 15, anchorAt: START + 15 * MINUTE } };
  const handed = (key: string): RoutineCheckResult => ({ run: { prompt: `Sort ${key}`, key } });

  it("start for what the checks find next, and the card can be answered until then", async () => {
    const h = harness();
    expect(CHECK_BOOT_HOLD_MS).toBeLessThan(15 * MINUTE);
    h.create(checked);
    h.answers.push(handed("first"));
    await h.at(15);
    h.asks("thread-1");
    for (const minute of [30, 45, 60]) await h.at(minute);
    expect(h.holds).toEqual([undefined, "running", undefined, undefined]);
    expect(h.runs()).toEqual([expect.objectContaining({ checkKey: "first", status: "waiting", attention: ROUTINE_PERSON_WAIT })]);
    expect(h.interrupted).toEqual([]);

    h.answers.push(handed("second"));
    await h.at(75);
    await h.at(76);
    expect(h.runs()).toEqual([
      expect.objectContaining({ checkKey: "first", ...UNANSWERED }),
      expect.objectContaining({ checkKey: "second", status: "running", threadId: "thread-2" }),
    ]);
    expect(h.interrupted).toEqual(["thread-1"]);
    expect(h.settled.map((run) => [run.checkKey, run.status])).toEqual([["first", "failed"]]);
  });

  it("wait while the run works on with the answer, or with the person in its chat", async () => {
    for (const person of [false, true]) {
      const h = harness();
      h.options.personTurn = () => person;
      h.create(checked);
      h.answers.push(handed("first"));
      await h.at(15);
      h.asks("thread-1");
      await h.at(46);
      h.answers.push(handed("second"));
      if (!person) h.cards.delete("thread-1");
      await h.at(60);
      await h.at(61);
      expect(h.runs()[0]).toMatchObject({ checkKey: "first", status: "waiting" });
      expect([h.interrupted, h.told]).toEqual([[], []]);
    }
  });

  it("are not held back by runs the person started that an app could not be read for", async () => {
    const h = harness(), { id } = h.create(checked), unread: RoutineCheckResult = { trouble: "Couldn't read Gmail. Reconnect it in Connected apps." };
    for (const minute of [16, 17, 18]) {
      h.answers.push(unread);
      h.manager.runNow(id);
      await h.at(minute);
    }
    h.answers.push(handed("first"));
    await h.at(30);
    expect(h.holds.at(-1)).toBeUndefined();
    expect(h.runs().map((run) => run.status)).toEqual(["failed", "failed", "failed", "running"]);
  });

  it("start when the person runs it now, for what its checks find", async () => {
    const h = harness();
    const routine = h.create(checked);
    h.answers.push(handed("first"));
    await h.at(15);
    h.asks("thread-1");
    await h.at(46);
    h.answers.push(handed("second"));
    h.manager.runNow(routine.id);
    await h.at(47);
    await h.at(48);
    expect(h.holds.at(-1)).toBeUndefined();
    expect(h.runs().at(-1)).toMatchObject({ manual: true, checkKey: "second", status: "running" });
  });

  it("wait for teammates as long as they work, whether or not a card is open too", async () => {
    for (const card of [false, true]) {
      const h = harness();
      h.create(checked);
      h.answers.push(handed("first"), handed("second"));
      await h.at(15);
      if (card) h.cards.add("thread-1");
      h.handsOn("thread-1");
      for (const minute of [30, 120, 600]) await h.at(minute);
      expect(h.holds).toEqual([undefined, "running", "running", "running"]);
      expect(h.runs()).toEqual([expect.objectContaining({ checkKey: "first", status: "waiting" })]);
    }
  });

  it("come further and further apart when what it worked on is handed out again each time, and the person is not told each time", async () => {
    const h = harness();
    h.create(checked);
    h.giveBack();
    h.answers.push(handed("first"));
    for (let minute = 15; minute <= 24 * 60; minute += 15) {
      if (minute === 30) h.answers.push(handed("second"));
      await h.at(minute);
      await h.at(minute + 1);
      for (const run of h.runs().filter((each) => each.status === "running")) h.asks(run.threadId!);
    }
    const starts = h.runs().map((run) => run.startedAt!);
    expect(starts.length).toBeGreaterThan(5);
    expect(starts.length).toBeLessThanOrEqual(12);
    expect(starts.at(-1)! - starts.at(-2)!).toBeGreaterThanOrEqual(3 * 60 * MINUTE);
    expect(h.runs().map((run) => run.status)).toEqual([...Array<string>(starts.length - 1).fill("failed"), "waiting"]);
    expect(h.told.length).toBeLessThanOrEqual(2);
  });

  it.each([
    ["sent to it", undefined],
    ["brought by a webhook or a connected app", { source: "webhook" as const, triggerId: "hook", botId: "scout" }],
  ])("start for the next event of a code automation, %s", async (_name, origin) => {
    const h = harness();
    const routine = h.create({ schedule: { type: "event" }, script: { code: "return { send: { prompt: 'Look' } };" } });
    const arrives = async (id: string, minute: number) => {
      h.answers.push(handed(id));
      h.setMinute(minute);
      h.manager.enqueueEvent(routine.id, { id, type: "form.sent" }, origin && { ...origin, deliveryId: id });
      await h.at(minute);
      await h.at(minute + 0.5);
    };
    await arrives("one", 5);
    h.asks("thread-1");
    await arrives("two", 10);
    await h.at(34);
    expect(h.runs().map((run) => run.status)).toEqual(["waiting", "queued"]);
    for (let minute = 36; minute <= 56; minute += 1) await h.at(minute);
    expect(h.runs()).toEqual([
      expect.objectContaining({ deliveryId: "one", ...UNANSWERED }),
      expect.objectContaining({ deliveryId: "two", status: "running" }),
    ]);
  });

  it("start for the next event of an automation that keeps one conversation", async () => {
    const h = harness();
    const arrives = (deliveryId: string, minute: number) => h.manager.enqueueWebhook({ webhookId: "hook", webhookName: "New lead", prompt: "Handle it", botId: "scout", runOn: "maus", deliveryId, receivedAt: START + minute * MINUTE, sameConversation: true });
    arrives("one", 0);
    await h.at(1);
    h.asks("thread-1");
    arrives("two", 2);
    await h.at(20);
    expect(h.runs().map((run) => run.status)).toEqual(["waiting", "queued"]);
    await h.at(31);
    expect(h.runs()).toEqual([
      expect.objectContaining({ deliveryId: "one", ...UNANSWERED }),
      expect.objectContaining({ deliveryId: "two", status: "running" }),
    ]);
  });
});
