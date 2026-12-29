// A webhook whose maker may no longer use a bot it reaches, beside the routines whose rule it follows (routine-barred.ts).
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { RoutineManager } from "./routines.ts";
import { WEBHOOK_PAUSED, WebhookManager, type WebhookManagerEvent } from "./webhooks.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const START = Date.parse("2026-12-26T09:00:00Z");
const settled = () => new Promise((resolve) => setImmediate(resolve));
const EVE = "p_eveeveeveeveeveeveevee", DAN = "p_dandandandandandandand";

function harness() {
  const dir = mkdtempSync(join(tmpdir(), "omb-webhook-barred-"));
  dirs.push(dir);
  const folder = join(dir, "hooks"), file = join(folder, "webhooks.json"), routineFolder = join(dir, "routines");
  /** Whom the bot was taken from, and the routines whose author may no longer have them run. */
  const lost = new Set<string>(), lostRoutines = new Set<string>(), at = { now: START }, frozen = { on: false };
  const started: string[] = [], interrupted: string[] = [], typing = new Set<string>(), delegated = new Set<string>(), emitted: WebhookManagerEvent[] = [];
  const barred = (id: string) => { const maker = hooks.now.work(id)?.maker; return lostRoutines.has(id) || (maker != null && lost.has(maker)); };
  const routines = new RoutineManager({
    file: join(routineFolder, "routines.json"), now: () => at.now, botState: () => "ready", barred, endBarredWebhooks: () => hooks.now.endBarred(), moveFrozen: () => frozen.on,
    createTask: () => ({ threadId: `thread-${started.length + 1}` }), startTurn: async (_botId, threadId) => { started.push(threadId); },
    interruptTurn: async (_botId, threadId) => { interrupted.push(threadId); }, personTurn: (threadId) => typing.has(threadId),
    hasPendingDelegations: (threadId) => delegated.has(threadId),
  });
  const make = () => new WebhookManager({
    file, now: () => at.now, emit: (event) => { emitted.push(event); }, botState: () => "ready", barred, endRuns: (ids, message) => routines.endWebhookRuns(ids, message),
    enqueue: (input) => routines.enqueueWebhook(input), findRun: (id, deliveryId) => routines.webhookRunReceipt(id, deliveryId),
    cancelQueued: (id, message) => routines.cancelQueuedWebhook(id, message), pendingRuns: (id) => routines.activeWebhookRunCount(id),
  });
  const hooks = { now: null as unknown as WebhookManager };
  hooks.now = make();
  const create = (name: string, maker?: string, more: Record<string, unknown> = {}) => hooks.now.create({ name, prompt: "Look at it", botId: "helpdesk", ...more } as never, maker);
  type Made = ReturnType<typeof create>;
  let calls = 0;
  /** What a call to its address is told. */
  const call = (made: Made): string => {
    try { return (hooks.now.receive(made.webhook.endpointId, made.secret, { payload: { n: ++calls } }) as { runId?: string }).runId ? "taken" : "?"; }
    catch (error) { return `${(error as { status?: number }).status} ${(error as Error).message}`; }
  };
  const isOn = (made: Made) => hooks.now.list().find((hook) => hook.id === made.webhook.id)?.enabled;
  const runs = (made: Made) => routines.listRuns().filter((run) => run.webhookId === made.webhook.id);
  /** The run in this conversation hands work on and waits for it. */
  const waits = (threadId: string) => {
    delegated.add(threadId);
    routines.handleRuntimeEvent({ eventId: `turn-${threadId}`, provider: "fake", threadId, createdAt: new Date(at.now).toISOString(), type: "turn.completed", ok: true });
  };
  const saved = () => JSON.parse(readFileSync(file, "utf8")) as { webhooks: Array<Record<string, unknown>> };
  /** While `work` runs, webhooks.json (or routines.json) cannot be written. */
  const unsaved = (work: () => void, where = folder) => {
    renameSync(where, `${where}-away`);
    writeFileSync(where, "");
    try { work(); } finally { rmSync(where); renameSync(`${where}-away`, where); }
  };
  return { hooks, make, routines, lost, lostRoutines, frozen, started, interrupted, typing, emitted, create, call, isOn, runs, waits, saved, unsaved, file, routineFolder };
}

const PAUSED = `409 ${WEBHOOK_PAUSED}`;

it("is off with the routines' own check, says so once, answers as a paused one, and stays off when its maker has the bot again", () => {
  const h = harness();
  const eves = h.create("Eve's", EVE), dans = h.create("Dan's", DAN), nobodys = h.create("Nobody's"), byHand = h.create("By hand", DAN, { enabled: false });
  h.routines.endBarred();
  expect([eves, dans, nobodys, byHand].map(h.isOn)).toEqual([true, true, true, false]);
  h.lost.add(EVE);
  h.emitted.length = 0;
  h.routines.endBarred();
  h.routines.endBarred();
  expect(h.emitted.map((event) => event.kind === "webhook" && [event.webhook.name, event.webhook.enabled])).toEqual([["Eve's", false]]);
  expect([eves, dans, nobodys].map(h.isOn)).toEqual([false, true, true]);
  expect([eves, byHand].map(h.call)).toEqual([PAUSED, PAUSED]);
  expect(h.hooks.now.listAttempts().map(({ outcome, statusCode, reason }) => ({ outcome, statusCode, reason }))).toEqual([
    { outcome: "rejected", statusCode: 409, reason: WEBHOOK_PAUSED }, { outcome: "rejected", statusCode: 409, reason: WEBHOOK_PAUSED },
  ]);
  expect([dans, nobodys].map(h.call)).toEqual(["taken", "taken"]);

  h.lost.clear();
  h.routines.endBarred();
  expect(h.call(eves)).toBe(PAUSED);
  h.hooks.now = h.make();
  expect(h.isOn(eves), "after a restart too").toBe(false);
  h.hooks.now.update(eves.webhook.id, { enabled: true });
  expect(h.call(eves)).toBe("taken");
  h.lost.add(EVE);
  expect(h.call(eves), "still hers, and asked again before the call is taken").toBe(PAUSED);
  expect(h.isOn(eves)).toBe(false);
});

it("ends the runs it has, one waiting and the one going on included, but no other webhook's, nor a turn its person started", async () => {
  const h = harness(), eves = h.create("Eve's", EVE), dans = h.create("Dan's", DAN);
  for (const hook of [eves, eves, dans]) expect(h.call(hook)).toBe("taken");
  await h.routines.tick();
  const [asks, works] = h.runs(eves).map((run) => run.threadId!);
  h.waits(asks!);
  expect(h.call(eves)).toBe("taken");
  expect(h.runs(eves).map((run) => run.status).sort()).toEqual(["queued", "running", "waiting"]);
  h.typing.add(asks!);
  h.lost.add(EVE);
  h.routines.endBarred();
  await settled();
  expect(h.runs(eves).map((run) => [run.status, run.error])).toEqual(Array(3).fill(["cancelled", WEBHOOK_PAUSED]));
  expect(h.interrupted).toEqual([works]);
  expect(h.runs(dans).map((run) => run.status)).toEqual(["running"]);
});

it("takes no sample for a draft whose maker may not use the bot", () => {
  const h = harness(), draft = h.create("Draft", EVE, { enabled: false, verificationPending: true });
  h.lost.add(EVE);
  expect(h.call(draft)).toBe(PAUSED);
  expect(h.hooks.now.list()[0]).toMatchObject({ enabled: false, verificationPending: true });
  expect(h.saved().webhooks[0]).not.toHaveProperty("verificationSample");
  h.lost.clear();
  expect(h.call(draft), "captured, not run").toBe("?");
  expect(h.hooks.now.list()[0]).toMatchObject({ verificationPending: false });
});

it("has a cancelled run's turn cut also when the cancel can't be saved", async () => {
  const h = harness(), dans = h.create("Dan's", DAN);
  expect(h.call(dans)).toBe("taken");
  await h.routines.tick();
  const run = h.runs(dans)[0]!;
  let cancelled!: Promise<unknown>;
  h.unsaved(() => { cancelled = h.routines.cancelRun(run.id); }, h.routineFolder);
  await expect(cancelled).rejects.toThrow();
  expect(h.interrupted).toEqual([run.threadId]);
  expect(h.runs(dans).map((one) => one.status)).toEqual(["cancelled"]);
});

it("is not run by hand either while its maker may not use the bot, as a paused one is once it is nobody's", () => {
  const h = harness(), eves = h.create("Eve's", EVE);
  h.lost.add(EVE);
  expect(() => h.hooks.now.test(eves.webhook.id)).toThrow(WEBHOOK_PAUSED);
  expect(h.isOn(eves)).toBe(false);
  h.hooks.now.update(eves.webhook.id, { name: "Orders" }, null);
  expect(h.hooks.now.test(eves.webhook.id)).toMatchObject({ runId: expect.any(String) });
});

it("comes back from an Undo switched off, and stays its maker's when the server itself turns it on", () => {
  const h = harness(), eves = h.create("Eve's", EVE);
  h.hooks.now.remove(eves.webhook.id);
  h.lost.add(EVE);
  h.emitted.length = 0;
  expect(h.hooks.now.restore(eves.webhook.id)).toMatchObject({ enabled: false });
  expect(h.emitted.map((event) => event.kind === "webhook" && event.webhook.enabled)).not.toContain(true);
  // As a bot's move does (bot-moves.ts), which names no person.
  h.hooks.now.update(eves.webhook.id, { enabled: true });
  expect(h.call(eves)).toBe(PAUSED);
  h.hooks.now.update(eves.webhook.id, { enabled: true }, null);
  expect(h.call(eves), "nobody's, so it is nobody's to lose").toBe("taken");
});

it("is left alone while a move of this place holds everything", () => {
  const h = harness(), eves = h.create("Eve's", EVE);
  h.lost.add(EVE);
  h.frozen.on = true;
  h.routines.endBarred();
  expect(h.isOn(eves)).toBe(true);
  h.frozen.on = false;
  h.routines.endBarred();
  expect(h.isOn(eves)).toBe(false);
});

it("is off and nobody's once its maker left, a deleted one too, and names what was on", async () => {
  const h = harness();
  const open = h.create("Open", EVE), off = h.create("Off", EVE, { enabled: false }), gone = h.create("Gone", EVE), dans = h.create("Dan's", DAN);
  h.hooks.now.remove(gone.webhook.id);
  expect(h.call(open)).toBe("taken");
  await h.routines.tick();
  expect(h.hooks.now.left(EVE)).toEqual([{ id: open.webhook.id, name: "Open", botId: "helpdesk" }]);
  await settled();
  expect([open, off, dans].map(h.isOn)).toEqual([false, false, true]);
  expect(h.runs(open).map((run) => [run.status, run.error])).toEqual([["cancelled", WEBHOOK_PAUSED]]);
  expect([open, off].map(h.call)).toEqual([PAUSED, PAUSED]);
  expect(h.hooks.now.restore(gone.webhook.id)).toMatchObject({ enabled: false });
  expect(JSON.stringify(h.saved())).not.toContain(EVE);
  expect(h.hooks.now.left(EVE)).toEqual([]);
  h.hooks.now.update(open.webhook.id, { enabled: true });
  expect(h.call(open), "for whoever turns it on").toBe("taken");
});

it("is off at once when its maker left, saved or not, and the try that saves it names it, once", () => {
  const h = harness(), eves = h.create("Eve's", EVE);
  h.emitted.length = 0;
  h.unsaved(() => {
    expect(() => h.hooks.now.left(EVE)).toThrow();
    expect(h.isOn(eves)).toBe(false);
    expect(h.emitted.map((event) => event.kind === "webhook" && [event.webhook.name, event.webhook.enabled])).toEqual([["Eve's", false]]);
    expect(() => h.hooks.now.left(EVE)).toThrow();
  });
  expect(h.saved().webhooks[0]).toMatchObject({ enabled: true, maker: EVE });
  expect(h.hooks.now.left(EVE)).toEqual([{ id: eves.webhook.id, name: "Eve's", botId: "helpdesk" }]);
  expect(h.saved().webhooks[0]).toMatchObject({ enabled: false });
  expect(h.saved().webhooks[0]).not.toHaveProperty("maker");
  expect(h.hooks.now.left(EVE)).toEqual([]);
});

it("is off for its leaver when its runs could not be ended, and the next try ends them", async () => {
  const h = harness(), eves = h.create("Eve's", EVE);
  expect(h.call(eves)).toBe("taken");
  await h.routines.tick();
  h.unsaved(() => expect(() => h.hooks.now.left(EVE)).toThrow(), h.routineFolder);
  expect(h.saved().webhooks[0]).toMatchObject({ enabled: false, maker: EVE });
  expect(h.runs(eves).map((run) => run.status)).toEqual(["running"]);
  expect(h.hooks.now.left(EVE)).toEqual([{ id: eves.webhook.id, name: "Eve's", botId: "helpdesk" }]);
  await settled();
  expect(h.runs(eves).map((run) => run.status)).toEqual(["cancelled"]);
  expect(h.saved().webhooks[0]).not.toHaveProperty("maker");
});

it("does not let a leave finish while its file cannot be read: which are theirs is in it", () => {
  const h = harness();
  h.create("Eve's", EVE);
  writeFileSync(h.file, "{");
  h.hooks.now = h.make();
  expect(() => h.hooks.now.left(EVE)).toThrow(/could not be read/);
  expect(readFileSync(h.file, "utf8")).toBe("{");
});

it("is saved as off by the next pass when it could not be at first, and neither file holds up the other's part", async () => {
  const h = harness(), eves = h.create("Eve's", EVE), dans = h.create("Dan's", DAN);
  const daily = h.routines.create({ name: "Daily", prompt: "Look", botId: "helpdesk", schedule: { type: "interval", everyMinutes: 60, anchorAt: START + 3_600_000 } });
  const on = () => h.routines.listRoutines().find((routine) => routine.id === daily.id)!.enabled;
  h.lost.add(EVE);
  h.lostRoutines.add(daily.id);
  h.unsaved(() => h.routines.endBarred());
  expect([h.isOn(eves), on()]).toEqual([false, false]);
  expect(h.saved().webhooks.find((hook) => hook.name === "Eve's")).toMatchObject({ enabled: true });
  await h.routines.tick();
  expect(h.saved().webhooks.find((hook) => hook.name === "Eve's")).toMatchObject({ enabled: false, maker: EVE });

  h.routines.update(daily.id, { enabled: true });
  h.lost.add(DAN);
  h.unsaved(() => expect(() => h.routines.endBarred()).toThrow(), h.routineFolder);
  expect([h.isOn(dans), on()], "a routine that could not be saved is tried again").toEqual([false, true]);
  h.routines.endBarred();
  expect(on()).toBe(false);
});

it("records its maker in its file alone, and reads one it cannot make out as nobody's", () => {
  const h = harness(), eves = h.create("Eve's", EVE), plain = h.create("Plain");
  expect(h.saved().webhooks.map((hook) => hook.maker)).toEqual([undefined, EVE]);
  expect(h.saved().webhooks[0]).not.toHaveProperty("maker");
  h.hooks.now.update(plain.webhook.id, { name: "Plain still" });
  expect(h.saved().webhooks[0]).not.toHaveProperty("maker");
  h.hooks.now.update(plain.webhook.id, { prompt: "Mine now" }, DAN);
  expect([eves, plain].map((made) => h.hooks.now.work(made.webhook.id)?.maker)).toEqual([EVE, DAN]);
  expect(JSON.stringify([h.hooks.now.list(), h.emitted, eves.webhook])).not.toMatch(/p_eve|p_dan/);
  const saved = h.saved();
  saved.webhooks[1]!.maker = 7;
  writeFileSync(h.file, JSON.stringify(saved));
  h.hooks.now = h.make();
  expect([eves, plain].map((made) => h.hooks.now.work(made.webhook.id)?.maker)).toEqual([null, DAN]);
});
