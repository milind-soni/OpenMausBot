import { createUnattendedWork } from "./unattended-work.ts";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CHECK_BOOT_HOLD_MS, CHECK_RUNS_PER_DAY } from "./routine-check-pacing.ts";
import { routineTaskKey } from "./routine-run-definition.ts";
import { CHECK_WAKE_MS, UNSEEN_CHECK_WAKE_MS, type SleepReads } from "./routine-due.ts";
import { RoutineManager, type Routine, type RoutineCheckResult, type RoutineChecks, type RoutineInput, type RoutineManagerOptions, type RoutineRun } from "./routines.ts";
import { Store } from "./store.ts";

const MINUTE = 60_000;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function harness(options: { bot?: () => "ready" | "busy" | "missing"; turn?: () => Promise<void>; resolveResultsThread?: RoutineManagerOptions["resolveResultsThread"] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-checks-"));
  dirs.push(dir);
  let now = new Date(2026, 9, 22, 9, 0, 0).getTime();
  const answers: RoutineCheckResult[] = [];
  const asked: Array<{ name: string; manual: boolean; hold?: string }> = [];
  const definitions: Routine[] = [];
  const settled: RoutineRun[] = [];
  const released: string[] = [];
  const started: Array<{ botId: string; threadId: string; prompt: string }> = [];
  const failed: Array<{ run: RoutineRun; alert: unknown }> = [];
  const deferred: RoutineRun[] = [];
  let thread = 0;
  const gate: { wait?: Promise<void> } = {};
  const asleep: { reads: SleepReads } = { reads: "connected" };
  const checks: RoutineChecks = {
    async check(routine, context) {
      definitions.push(routine);
      asked.push({ name: routine.name, manual: context.manual, ...(context.hold ? { hold: context.hold } : {}) });
      await gate.wait;
      return answers.shift() ?? {};
    },
    release: (key) => released.push(key),
    settled: (run) => settled.push(run),
    sleepReads: () => asleep.reads,
  };
  const make = () => new RoutineManager({
    file: join(dir, "routines.json"), now: () => now, botState: options.bot ?? (() => "ready"),
    createTask: () => ({ threadId: `thread-${++thread}` }),
    startTurn: async (botId, threadId, prompt) => { started.push({ botId, threadId, prompt }); await options.turn?.(); },
    onRunFailed: (run, alert) => failed.push({ run, alert }),
    onRunDeferred: (run) => deferred.push(run),
    resolveResultsThread: options.resolveResultsThread,
    checks,
  });
  let manager = make();
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
  const tick = async () => { await manager.tick(); await settle(); };
  const watch = (extra: Partial<RoutineInput> = {}) => manager.create({
    name: "Keep an eye on my day", prompt: "Check my day.", botId: "chief",
    schedule: { type: "interval", everyMinutes: 15, anchorAt: now + 15 * MINUTE }, checks: ["calendar", "mail", "runs"], access: "read-and-draft", deliver: "brief", ...extra,
  });
  const complete = (run: RoutineRun, ok = true, error?: string) => {
    if (error) manager.handleRuntimeEvent({ type: "runtime.error", threadId: run.threadId!, message: error } as never);
    manager.handleRuntimeEvent({ type: "turn.completed", threadId: run.threadId!, ok, stopReason: ok ? "end_turn" : "refusal" } as never);
  };
  return {
    get manager() { return manager; }, gate, asleep, answers, asked, definitions, settled, released, started, failed, deferred, tick, watch, complete, settle,
    advance: (ms: number) => { now += ms; },
    now: () => now,
    restart: () => { manager = make(); },
    file: join(dir, "routines.json"),
  };
}

const past = (h: ReturnType<typeof harness>, ms: number) => { h.advance(ms); return h.tick(); };

describe("routines with checks", () => {
  it.each(["manual", "scheduled"])("drops a %s check that finishes after close without changing its receipt", async (mode) => {
    const h = harness();
    const routine = h.watch();
    let open!: () => void;
    h.gate.wait = new Promise((resolve) => { open = resolve; });
    h.answers.push({ run: { prompt: "Late inbox result", key: "late-batch" } });
    if (mode === "manual") h.manager.runNow(routine.id);
    else h.advance(CHECK_BOOT_HOLD_MS + 15 * MINUTE);
    await h.tick();
    const before = readFileSync(h.file, "utf8");
    h.manager.close();
    open();
    await h.settle();
    expect(h.started).toEqual([]);
    expect(h.released).toEqual(["late-batch"]);
    expect(readFileSync(h.file, "utf8")).toBe(before);
    await h.tick();
    expect(h.asked).toHaveLength(1);
  });

  it("does not restart scheduling or accept a new manual run after close", async () => {
    const h = harness();
    const routine = h.watch({ runOnStartup: true });
    h.manager.close();
    const before = readFileSync(h.file, "utf8");
    try {
      h.advance(CHECK_BOOT_HOLD_MS + 15 * MINUTE);
      h.manager.start();
      await h.tick();
      expect(h.manager.runNow(routine.id)).toBeNull();
      expect(h.asked).toEqual([]);
      expect(h.started).toEqual([]);
      expect(readFileSync(h.file, "utf8")).toBe(before);
    } finally { h.manager.stop(); }
  });

  it("keeps the next queued run untouched when close happens while dispatch is awaited", async () => {
    let open!: () => void;
    const pending = new Promise<void>((resolve) => { open = resolve; });
    const h = harness({ turn: () => pending });
    const routine = h.watch({ checks: null });
    const first = h.manager.runNow(routine.id)!;
    const second = h.manager.runNow(routine.id)!;
    await h.settle();
    expect(h.started).toHaveLength(1);
    h.manager.close();
    open();
    await h.settle();
    expect(h.started).toHaveLength(1);
    expect(h.manager.listRuns()).toEqual([
      expect.objectContaining({ id: first.id, status: "running" }),
      expect.objectContaining({ id: second.id, status: "queued" }),
    ]);
  });

  it.each(["run", "trouble", "quiet"])("rechecks an edited definition before using a pending %s result", async (result) => {
    const h = harness();
    const routine = h.watch({ botId: "bot-a", checks: ["mail"], prompt: "Old mail instructions" });
    let open!: () => void;
    h.gate.wait = new Promise((resolve) => { open = resolve; });
    h.answers.push(result === "run" ? { run: { prompt: "Private mail for bot A", key: "old-mail" } }
      : result === "trouble" ? { trouble: "Old mail error", wakeAt: h.now() + MINUTE } : {});
    h.answers.push({ run: { prompt: "Current calendar for bot B", key: "new-calendar" } });
    await past(h, CHECK_BOOT_HOLD_MS + 15 * MINUTE);
    expect(h.asked).toHaveLength(1);
    h.manager.update(routine.id, { botId: "bot-b", checks: ["calendar"], prompt: "New calendar instructions" });
    open();
    await h.settle();
    expect(h.asked).toHaveLength(2);
    expect(h.definitions[1]).toMatchObject({ botId: "bot-b", checks: ["calendar"], prompt: "New calendar instructions" });
    expect(h.released).toEqual(result === "run" ? ["old-mail"] : []);
    expect(h.manager.listRuns()).toEqual([expect.objectContaining({ botId: "bot-b", checkKey: "new-calendar" })]);
    expect(h.started).toEqual([expect.objectContaining({ botId: "bot-b", prompt: expect.stringContaining("Current calendar for bot B") })]);
    expect(h.started[0]!.prompt).not.toContain("Private mail for bot A");
    expect(h.manager.listRoutines()[0]).not.toHaveProperty("checkTrouble");
  });

  it("rechecks a pending manual run when its instructions change within the same millisecond", async () => {
    const h = harness();
    const routine = h.watch();
    let open!: () => void;
    h.gate.wait = new Promise((resolve) => { open = resolve; });
    h.answers.push({ run: { prompt: "Old instructions", key: "old-batch" } }, { run: { prompt: "New instructions", key: "new-batch" } });
    const manual = h.manager.runNow(routine.id)!;
    await h.tick();
    h.manager.update(routine.id, { prompt: "New instructions" });
    open();
    await h.settle();
    expect(h.released).toEqual(["old-batch"]);
    expect(h.manager.listRuns()).toEqual([expect.objectContaining({ id: manual.id, manual: true, checkKey: "new-batch" })]);
    expect(h.started[0]!.prompt).toContain("New instructions");
    expect(h.started[0]!.prompt).not.toContain("Old instructions");
  });

  it("keeps a rechecked manual run's bot and access aligned with its current definition", async () => {
    const h = harness();
    const routine = h.watch({ botId: "bot-a", checks: ["mail"] });
    let open!: () => void;
    h.gate.wait = new Promise((resolve) => { open = resolve; });
    h.answers.push({ run: { prompt: "Old mail", key: "old-batch" } }, { run: { prompt: "Current calendar", key: "new-batch" } });
    const manual = h.manager.runNow(routine.id)!;
    await h.tick();
    h.manager.update(routine.id, { botId: "bot-b", checks: ["calendar"], access: null, deliver: null });
    open();
    await h.settle();
    expect(h.manager.listRuns()).toEqual([expect.objectContaining({ id: manual.id, botId: "bot-b", checkKey: "new-batch" })]);
    expect(h.manager.listRuns()[0]!.access).toBeUndefined();
    expect(h.manager.listRuns()[0]!.deliver).toBeUndefined();
    expect(h.started[0]!.botId).toBe("bot-b");
  });

  it("fails a queued blocker retry when its bot is removed during checks", async () => {
    const h = harness();
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const botA = store.createBot({ name: "A" }), botB = store.createBot({ name: "B" });
    const routine = h.watch({ botId: botB.id, checks: ["mail"] });
    const work = createUnattendedWork({
      store,
      policy: () => ({ enabled: true }),
      run: (id, _wakeKey, retry) => h.manager.runNow(id, undefined, retry),
      retryRun: (id) => h.manager.runById(id),
    });
    const opened = work.consider({
      routineId: routine.id, runId: "blocked", taskKey: routineTaskKey(routine), schedule: routine.schedule, threadId: botB.threadId, botId: botB.id,
      approvalMode: "ask", question: "Grant access to the database", report: "", at: Date.now(),
    });
    if (opened.action !== "post") throw new Error("expected a blocker");
    work.attached(opened.blockerId, "question");
    let release!: () => void;
    h.gate.wait = new Promise((resolve) => { release = resolve; });
    h.answers.push({ run: { prompt: "Private mail for bot B", key: "old-batch" } });
    store.appendMessage(botB.threadId, { role: "user", kind: "text", text: "Access granted for B", replyToId: "question" });
    expect(work.settledByPerson("question").outcome).toBe("queued");
    await h.tick();
    const [queued] = h.manager.listRuns();
    expect(h.asked).toHaveLength(1);
    h.manager.update(routine.id, { botId: botA.id });
    release();
    await h.settle();
    expect(h.manager.runById(queued!.id)).toMatchObject({ botId: botB.id, status: "failed", unattendedRetry: "pending" });
    expect(h.released).toEqual(["old-batch"]);
    expect(h.started).toEqual([]);
    expect(work.settledByPerson("question").outcome).toBe("refused");
    expect(work.isOpen("question")).toBe(true);
  });

  it.each([
    { edit: false, botId: "bot-a" },
    { edit: true, botId: "bot-b" },
  ])("reports a checked manual run to $botId's main chat (bot edit: $edit)", async ({ edit, botId }) => {
    const h = harness({ resolveResultsThread: (routine) => ({ threadId: `${routine.botId}-main`, main: true }) });
    const routine = h.watch({ botId: "bot-a", deliver: null });
    let open!: () => void;
    h.gate.wait = new Promise((resolve) => { open = resolve; });
    h.answers.push({ run: { prompt: "Checked work", key: "batch-1" } });
    if (edit) h.answers.push({ run: { prompt: "Current bot's work", key: "batch-2" } });
    const manual = h.manager.runNow(routine.id)!;
    expect(manual.resultsThreadId).toBe("bot-a-main");
    expect(h.manager.listRoutines()[0]!.resultsThreadId).toBeUndefined();
    await h.tick();
    if (edit) h.manager.update(routine.id, { botId });
    open();
    await h.settle();
    const [run] = h.manager.listRuns();
    expect(run).toMatchObject({ id: manual.id, botId, status: "running", resultsThreadId: `${botId}-main`, checkKey: edit ? "batch-2" : "batch-1" });
    expect(h.manager.listRoutines()[0]!.resultsThreadId).toBeUndefined();
    h.complete(run!);
    expect(h.settled.at(-1)).toMatchObject({ id: manual.id, status: "completed", resultsThreadId: `${botId}-main` });
  });

  it("a check that finds nothing starts no AI turn and leaves no run, only when it last checked", async () => {
    const h = harness();
    const routine = h.watch();
    await past(h, CHECK_BOOT_HOLD_MS + 15 * MINUTE);
    expect(h.asked).toEqual([{ name: "Keep an eye on my day", manual: false }]);
    expect(h.manager.listRuns()).toEqual([]);
    expect(h.started).toEqual([]);
    expect(h.manager.listRoutines()[0]).toMatchObject({ id: routine.id, checkedAt: h.now() });
    expect(h.manager.listRoutines()[0].nextRunAt).toBeGreaterThan(h.now());
  });

  it("items that need the AI become one run with the checks' prompt, kept or released once it ends", async () => {
    const h = harness();
    h.watch();
    h.answers.push({ run: { prompt: "[Records from Gmail]\ntwo new emails", key: "batch-1" } });
    await past(h, CHECK_BOOT_HOLD_MS + 15 * MINUTE);
    const [run] = h.manager.listRuns();
    expect(run).toMatchObject({ status: "running", checkKey: "batch-1", access: "read-and-draft", deliver: "brief", triggerSource: "schedule" });
    expect(h.started).toHaveLength(1);
    expect(h.started[0]!.prompt).toContain("[Records from Gmail]\ntwo new emails");
    expect(h.manager.listRoutines()[0].checkedAt).toBeUndefined();
    h.complete(h.manager.listRuns()[0]!);
    expect(h.settled.map((one) => [one.checkKey, one.status])).toContainEqual(["batch-1", "completed"]);
  });

  it("reports a check whose result cannot be written, releases its items and checks again later", async () => {
    const h = harness();
    h.watch();
    h.answers.push({ run: { prompt: "batch", key: "batch-1" } });
    let open!: () => void;
    h.gate.wait = new Promise((resolve) => { open = resolve; });
    h.advance(CHECK_BOOT_HOLD_MS + 15 * MINUTE);
    await h.tick();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const save = vi.spyOn(h.manager as unknown as { save(): void }, "save").mockImplementation(() => { throw new Error("fixture disk full"); });
    try {
      open();
      await h.settle();
      expect(logged).toHaveBeenCalledWith(expect.stringMatching(/^routines: /), expect.objectContaining({ message: "fixture disk full" }));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      save.mockRestore();
      logged.mockRestore();
    }
    expect(h.released).toEqual(["batch-1"]);
    expect(h.manager.listRuns()).toEqual([]);
    delete h.gate.wait;
    h.answers.push({ run: { prompt: "batch", key: "batch-1" } });
    await past(h, 15 * MINUTE);
    expect(h.manager.listRuns()).toEqual([expect.objectContaining({ status: "running", checkKey: "batch-1" })]);
  });

  it("checks keep running while their run works, but hand the AI nothing until it ends", async () => {
    const h = harness();
    h.watch();
    h.answers.push({ run: { prompt: "batch", key: "batch-1" } });
    await past(h, CHECK_BOOT_HOLD_MS + 15 * MINUTE);
    await past(h, 15 * MINUTE);
    expect(h.asked.at(-1)).toEqual({ name: "Keep an eye on my day", manual: false, hold: "running" });
    expect(h.manager.listRuns()).toHaveLength(1);
  });

  it("waits two minutes after start before the first check", async () => {
    const h = harness();
    h.watch({ schedule: { type: "interval", everyMinutes: 15, anchorAt: h.now() + MINUTE } });
    await past(h, MINUTE);
    expect(h.asked).toEqual([]);
    await past(h, CHECK_BOOT_HOLD_MS - MINUTE);
    expect(h.asked).toHaveLength(1);
  });

  it("after a long sleep the missed checks merge into one, never a missed run", async () => {
    const h = harness();
    h.watch();
    await past(h, 13 * 60 * MINUTE);
    expect(h.asked).toHaveLength(1);
    expect(h.manager.listRuns()).toEqual([]);
    expect(h.failed).toEqual([]);
    await h.tick();
    expect(h.asked).toHaveLength(1);
  });

  it("only the next on-time job keeps the computer awake; a Cloud also wakes hourly, and it runs the checks then", async () => {
    const h = harness();
    h.watch();
    expect(h.manager.wakeHold()).toEqual({ hold: false });
    expect(h.manager.nextDueAt()).toBe(h.now() + CHECK_WAKE_MS);
    const reminder = h.now() + CHECK_BOOT_HOLD_MS + 40 * MINUTE;
    h.answers.push({ wakeAt: reminder });
    await past(h, CHECK_BOOT_HOLD_MS + 15 * MINUTE);
    expect(h.manager.nextDueAt()).toBe(reminder);
    expect(h.manager.wakeHold()).toEqual({ hold: true, reason: "due", at: reminder });
    h.advance(reminder - h.now());
    await h.tick();
    expect(h.asked).toHaveLength(2);
    expect(h.manager.wakeHold()).toEqual({ hold: false });
    expect(h.manager.nextDueAt()).toBe(reminder + CHECK_WAKE_MS);
    h.advance(CHECK_WAKE_MS);
    await h.tick();
    expect(h.asked).toHaveLength(3);
  });

  it("a Cloud with no app connected wakes for a meeting prep on time, else six hours after its last check, and hourly once one is", async () => {
    const h = harness();
    h.watch();
    h.asleep.reads = "unconnected";
    expect(h.manager.nextDueAt()).toBe(h.now() + UNSEEN_CHECK_WAKE_MS);
    const prep = h.now() + CHECK_BOOT_HOLD_MS + 40 * MINUTE;
    h.answers.push({ wakeAt: prep });
    await past(h, CHECK_BOOT_HOLD_MS + 15 * MINUTE);
    expect(h.manager.nextDueAt()).toBe(prep);
    h.advance(prep - h.now());
    await h.tick();
    expect(h.manager.nextDueAt()).toBe(h.now() + UNSEEN_CHECK_WAKE_MS);
    h.asleep.reads = "nothing";
    expect(h.manager.nextDueAt()).toBeNull();
    h.asleep.reads = "connected";
    expect(h.manager.nextDueAt()).toBe(h.now() + CHECK_WAKE_MS);
  });

  it("a read that fails is never nothing new: the routine says why and keeps no checked time", async () => {
    const h = harness();
    h.watch();
    h.answers.push({ trouble: "Couldn't read Gmail. Reconnect it in Connected apps." });
    await past(h, CHECK_BOOT_HOLD_MS + 15 * MINUTE);
    expect(h.manager.listRoutines()[0]).toMatchObject({ checkTrouble: "Couldn't read Gmail. Reconnect it in Connected apps." });
    expect(h.manager.listRoutines()[0].checkedAt).toBeUndefined();
    await past(h, 15 * MINUTE);
    expect(h.manager.listRoutines()[0].checkTrouble).toBeUndefined();
    expect(h.manager.listRoutines()[0].checkedAt).toBe(h.now());
  });

  it("starts at most the day's runs, then holds the rest", async () => {
    const h = harness();
    h.watch({ schedule: { type: "interval", everyMinutes: 5, anchorAt: h.now() + 5 * MINUTE } });
    h.advance(CHECK_BOOT_HOLD_MS);
    for (let index = 0; index < CHECK_RUNS_PER_DAY; index++) {
      h.answers.push({ run: { prompt: `batch ${index}`, key: `batch-${index}` } });
      await past(h, 5 * MINUTE);
      h.complete(h.manager.listRuns()[0]!);
    }
    await past(h, 5 * MINUTE);
    expect(h.asked.at(-1)?.hold).toBe("capped");
    expect(h.manager.listRuns()).toHaveLength(CHECK_RUNS_PER_DAY);
  });

  it("after a failed run it backs off, longer each time, and tells the owner once per streak", async () => {
    const h = harness();
    h.watch({ schedule: { type: "interval", everyMinutes: 5, anchorAt: h.now() + CHECK_BOOT_HOLD_MS + 5 * MINUTE } });
    h.answers.push({ run: { prompt: "batch", key: "batch-1" } });
    await past(h, CHECK_BOOT_HOLD_MS + 5 * MINUTE);
    h.complete(h.manager.listRuns()[0]!, false, "The model refused the request");
    expect(h.failed).toHaveLength(1);
    expect(h.failed[0]!.alert).toBeUndefined();
    await past(h, 5 * MINUTE);
    expect(h.asked.at(-1)?.hold).toBe("backoff");
    for (let index = 0; index < 3; index++) await past(h, 5 * MINUTE);
    h.answers.push({ run: { prompt: "batch", key: "batch-2" } });
    await past(h, 5 * MINUTE);
    const second = h.manager.listRuns().find((run) => run.checkKey === "batch-2")!;
    expect(second).toBeDefined();
    h.complete(second, false, "Another refusal");
    expect(h.failed).toHaveLength(2);
    expect(h.failed[1]!.alert).toBeNull();
    for (let index = 0; index < 4; index++) await past(h, 5 * MINUTE);
    expect(h.asked.at(-1)?.hold).toBe("backoff");
    for (let index = 0; index < 4; index++) await past(h, 5 * MINUTE);
    expect(h.asked.at(-1)?.hold).toBeUndefined();
  });

  it("a checked run waits for a busy bot without a notice, and never fails for being busy", async () => {
    let state: "ready" | "busy" = "busy";
    const h = harness({ bot: () => state });
    h.watch();
    h.answers.push({ run: { prompt: "batch", key: "batch-1" } });
    await past(h, CHECK_BOOT_HOLD_MS + 15 * MINUTE);
    for (let index = 0; index < 8; index++) await past(h, 15 * MINUTE);
    expect(h.manager.listRuns()[0]).toMatchObject({ status: "queued", checkKey: "batch-1" });
    expect(h.deferred).toEqual([]);
    expect(h.failed).toEqual([]);
    state = "ready";
    await h.tick();
    expect(h.manager.listRuns()[0].status).toBe("running");
  });

  it("Run now with nothing new says what it checked and, for a brief watch, where findings go", async () => {
    const h = harness();
    const brief = h.watch();
    const plain = h.watch({ checks: ["mail"], deliver: null });
    h.advance(CHECK_BOOT_HOLD_MS);
    h.answers.push({ read: ["calendar", "mail", "runs"] }, { read: ["mail"] });
    const briefRun = h.manager.runNow(brief.id)!;
    const plainRun = h.manager.runNow(plain.id)!;
    await h.settle();
    expect(h.manager.listRuns().find((run) => run.id === briefRun.id)).toMatchObject({
      status: "completed",
      output: "Checked your calendar, mail and other automations' results: nothing new needed the AI, so no run started. Anything worth knowing goes to your brief.",
      outputCode: "routines.server.nothingNewBrief",
      outputParams: { checked: "routines.server.part.checkedCalendarMailRuns" },
    });
    expect(h.manager.listRuns().find((run) => run.id === plainRun.id)).toMatchObject({
      status: "completed",
      output: "Checked your mail: nothing new needed the AI, so no run started.",
      outputCode: "routines.server.nothingNewChecked",
    });
  });

  it("a quiet Run now names only the sources its checks read, never one they skipped", async () => {
    const h = harness();
    const routine = h.watch();
    h.advance(CHECK_BOOT_HOLD_MS);
    h.answers.push({ read: ["mail", "runs"] }, {});
    const partly = h.manager.runNow(routine.id)!;
    await h.settle();
    const nothing = h.manager.runNow(routine.id)!;
    await h.settle();
    expect(h.manager.listRuns().find((run) => run.id === partly.id)).toMatchObject({
      output: "Checked your mail and your other automations' results: nothing new needed the AI, so no run started. Anything worth knowing goes to your brief.",
      outputParams: { checked: "routines.server.part.checkedMailRuns" },
    });
    expect(h.manager.listRuns().find((run) => run.id === nothing.id)).toMatchObject({ output: "Nothing new since the last check", outputCode: "routines.server.nothingNew" });
  });

  it("a Run now during another run of the routine says its finds wait, not that nothing needed the AI", async () => {
    const h = harness();
    const routine = h.watch();
    h.answers.push({ run: { prompt: "batch", key: "batch-1" } });
    await past(h, CHECK_BOOT_HOLD_MS + 15 * MINUTE);
    h.answers.push({ read: ["mail"] });
    const manual = h.manager.runNow(routine.id)!;
    await h.settle();
    expect(h.asked.at(-1)).toEqual({ name: "Keep an eye on my day", manual: true, hold: "running" });
    expect(h.manager.listRuns().find((run) => run.id === manual.id)).toMatchObject({
      status: "completed",
      output: "Checked your mail while another run of this automation was still going: work that needs a new AI run waits until it ends.",
      outputCode: "routines.server.nothingNewHeld",
    });
  });

  it("Run now checks first: nothing new completes quietly, found items fill the run", async () => {
    const h = harness();
    const routine = h.watch();
    h.advance(CHECK_BOOT_HOLD_MS);
    const quiet = h.manager.runNow(routine.id)!;
    await h.settle();
    expect(h.asked).toEqual([{ name: "Keep an eye on my day", manual: true }]);
    expect(h.manager.listRuns().find((run) => run.id === quiet.id)).toMatchObject({ status: "completed", report: { state: "quiet" } });
    expect(h.started).toEqual([]);
    h.answers.push({ run: { prompt: "batch", key: "batch-1" } });
    const found = h.manager.runNow(routine.id)!;
    await h.settle();
    await h.tick();
    expect(h.manager.listRuns().find((run) => run.id === found.id)).toMatchObject({ status: "running", checkKey: "batch-1", manual: true });
    expect(h.started).toHaveLength(1);
  });

  it("reports a quiet blocker retry as undelivered and releases the open blocker", async () => {
    const h = harness();
    const routine = h.watch();
    const wakes: string[] = [];
    const work = createUnattendedWork({
      policy: () => ({ enabled: true }),
      run: (id, key, retry) => { wakes.push(key); return h.manager.runNow(id, undefined, retry); },
    });
    const opened = work.consider({
      routineId: routine.id, runId: "blocked", taskKey: routineTaskKey(routine), schedule: routine.schedule, threadId: "results", botId: routine.botId,
      approvalMode: "ask", question: "Grant access to the database", report: "", at: Date.now(),
    });
    if (opened.action !== "post") throw new Error("expected a blocker");
    work.attached(opened.blockerId, "question");
    h.advance(CHECK_BOOT_HOLD_MS);
    expect(work.settledByPerson("question").outcome).toBe("queued");
    await h.settle();
    const [retry] = h.manager.listRuns();
    expect(retry).toMatchObject({ status: "failed", error: expect.stringContaining("The blocker retry was not delivered") });
    expect(h.started).toEqual([]);
    work.runChanged(retry!);
    expect(work.isOpen("question")).toBe(true);
    expect(work.settledByPerson("question").outcome).toBe("queued");
    expect(wakes).toEqual([`${opened.blockerId}:1`, `${opened.blockerId}:1`]);
  });

  it("pausing the routine stops its checks, and a run found as it paused is released", async () => {
    const h = harness();
    const routine = h.watch();
    h.manager.update(routine.id, { enabled: false });
    await past(h, CHECK_BOOT_HOLD_MS + 60 * MINUTE);
    expect(h.asked).toEqual([]);
    h.manager.update(routine.id, { enabled: true });
    let answer!: () => void;
    h.gate.wait = new Promise<void>((resolve) => { answer = resolve; });
    h.answers.push({ run: { prompt: "batch", key: "batch-1" } });
    await past(h, 15 * MINUTE);
    expect(h.asked).toHaveLength(1);
    h.manager.update(routine.id, { enabled: false });
    answer();
    await h.settle();
    expect(h.manager.listRuns()).toEqual([]);
    expect(h.released).toEqual(["batch-1"]);
  });

  it("keeps checks, access and delivery across restarts, and an edit can remove them", async () => {
    const h = harness();
    const routine = h.watch();
    h.restart();
    expect(h.manager.listRoutines()[0]).toMatchObject({ checks: ["calendar", "mail", "runs"], access: "read-and-draft", deliver: "brief" });
    const saved = JSON.parse(readFileSync(h.file, "utf8")).routines[0];
    expect(saved).toMatchObject({ checks: ["calendar", "mail", "runs"], access: "read-and-draft", deliver: "brief" });
    const plain = h.manager.update(routine.id, { checks: null, access: null, deliver: null })!;
    expect(plain.checks).toBeUndefined();
    expect(plain.access).toBeUndefined();
    expect(plain.deliver).toBeUndefined();
  });

  it("refuses checks it does not know, and checks on a routine that runs once", () => {
    const h = harness();
    expect(() => h.watch({ checks: ["mail", "weather" as never] })).toThrow("Choose checks from calendar, mail and runs");
    expect(() => h.watch({ schedule: { type: "once", at: h.now() + MINUTE } })).toThrow("Checks need a bot routine that repeats");
    expect(() => h.watch({ access: "everything" as never })).toThrow("Choose read-and-draft access or none");
  });
});

describe("a stopped Cloud with nothing connected: boot, check, sleep", () => {
  it("settles after one check per boot, never waking hourly", async () => {
    const h = harness();
    let bootAsked = 0;
    // As routine-checks keeps its lookup in memory: connected (not known) until a check runs in this process, then unconnected.
    Object.defineProperty(h.asleep, "reads", { get: (): SleepReads => (h.asked.length === bootAsked ? "connected" : "unconnected") });
    const restart = () => { h.restart(); bootAsked = h.asked.length; };
    const due = () => { const at = h.manager.nextDueAt(); return at === null ? null : Math.round((at - h.now()) / MINUTE); };
    h.watch();
    expect(due()).toBe(60);
    await past(h, CHECK_BOOT_HOLD_MS + 15 * MINUTE);
    expect(h.asked).toHaveLength(1);
    expect(due()).toBe(6 * 60);

    h.advance(5 * 60 * MINUTE);
    restart();
    expect(due()).toBeLessThanOrEqual(0);
    await past(h, CHECK_BOOT_HOLD_MS);
    expect(h.asked).toHaveLength(2);
    expect(due()).toBe(6 * 60);

    h.advance(3 * MINUTE);
    restart();
    await past(h, 2 * MINUTE);
    expect(h.asked).toHaveLength(2);
    const before = due()!;
    expect(before).toBeGreaterThan(0);
    expect(before).toBeLessThanOrEqual(60);

    h.advance((before - 1) * MINUTE);
    restart();
    await past(h, CHECK_BOOT_HOLD_MS);
    expect(h.asked).toHaveLength(3);
    expect(due()).toBe(6 * 60);
  });
});
