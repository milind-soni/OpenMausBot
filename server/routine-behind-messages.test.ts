import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createWaitingLine, LONGEST_WAIT_MS, RUN_FIRST_AFTER_MS } from "./platform/waiting.ts";
import { RoutineManager } from "./routines.ts";

const TURN_MS = 20_000;
let dir: string, manager: RoutineManager, line: ReturnType<typeof createWaitingLine>;
let answering: string | null, started: string[], accepts: boolean, sent: number, refusal: string | null, bots: Set<string>;

/** The turn of a bot that answers in one conversation at a time. */
function begin(what: string) {
  answering = what;
  started.push(what);
}
async function finish() {
  const ended = answering!;
  answering = null;
  if (ended.startsWith("thread-")) manager.handleRuntimeEvent({ eventId: ended, provider: "fake", threadId: ended, createdAt: new Date().toISOString(), type: "turn.completed", ok: true });
  manager.botChanged();
  await vi.advanceTimersByTimeAsync(1_000);
}
const send = (subject: string) => {
  const run = `${subject}-${++sent}`;
  line.add({ run, bot: "scout", subject, since: Date.now(), allowed: () => bots.has("scout"), end() {}, start() {
    if (accepts) begin(run);
    return accepts;
  } });
  return run;
};
const event = (deliveryId: string) => manager.enqueueWebhook({ webhookId: "hook", webhookName: "Orders", prompt: deliveryId, botId: "scout", runOn: "maus", deliveryId, receivedAt: Date.now() });
/** Customers keep the bot busy for `ms`, with one more message always waiting. */
async function busyFor(ms: number) {
  for (const until = Date.now() + ms; Date.now() < until;) {
    send("customer");
    await vi.advanceTimersByTimeAsync(Math.min(TURN_MS, until - Date.now()) - 1_000);
    if (Date.now() + 1_000 < until) await finish(); else await vi.advanceTimersByTimeAsync(1_000);
  }
}

/** A server with the routines saved in `dir`, and nobody's message waiting. */
async function boot() {
  manager = new RoutineManager({
    file: join(dir, "routines.json"),
    botState: (bot) => !bots.has(bot) ? "missing" : answering ? "busy" : "ready",
    capText: () => refusal,
    messages: { goesBefore: (bot, ms) => line.goesBefore(bot, ms), runStarted: (bot) => line.runStarted(bot) },
    createTask: () => ({ threadId: `thread-${started.filter((what) => what.startsWith("thread-")).length + 1}` }),
    startTurn: async (_bot, threadId) => { begin(threadId); },
  });
  line = createWaitingLine({ placeFree: () => !answering, places: () => 1, now: Date.now, runWaited: (bot) => manager.runWaited(bot), lookAtRuns: () => manager.botChanged() });
  manager.start();
  await vi.advanceTimersByTimeAsync(1);
}

beforeEach(async () => {
  vi.useFakeTimers({ now: Date.parse("2026-09-13T08:00:00Z") });
  dir = mkdtempSync(join(tmpdir(), "omb-behind-messages-"));
  answering = null; started = []; accepts = true; sent = 0; refusal = null; bots = new Set(["scout"]);
  await boot();
});
afterEach(() => {
  line.close();
  manager.close();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

it("answers a customer who came later before a run that waited less than five minutes, then starts the run", async () => {
  begin("someone");
  event("order");
  await vi.advanceTimersByTimeAsync(LONGEST_WAIT_MS);
  send("customer");
  await finish();
  expect(started).toEqual(["someone", "customer-1"]);
  await finish();
  expect(started).toEqual(["someone", "customer-1", "thread-1"]);
});

it("gives a run that waited five minutes the next free place, before a customer who waits too", async () => {
  begin("someone");
  event("order");
  await busyFor(RUN_FIRST_AFTER_MS - 5_000);
  send("customer");
  await finish();
  expect(started.at(-1)).toMatch(/^customer/);
  send("customer");
  await vi.advanceTimersByTimeAsync(TURN_MS);
  await finish();
  expect(started.at(-1)).toBe("thread-1");
  await finish();
  expect(started.at(-1)).toMatch(/^customer/);
});

it("takes turns between customers and runs that all waited five minutes", async () => {
  begin("someone");
  for (const order of ["one", "two", "three"]) event(order);
  await vi.advanceTimersByTimeAsync(RUN_FIRST_AFTER_MS);
  for (const customer of ["ann", "bob"]) send(customer);
  for (let turn = 0; turn < 5; turn++) await finish();
  expect(started.slice(1)).toEqual(["thread-1", "ann-1", "thread-2", "bob-2", "thread-3"]);
});

it("starts every old run in turn while customers keep writing without a pause", async () => {
  begin("someone");
  for (const order of ["one", "two", "three"]) event(order);
  await busyFor(RUN_FIRST_AFTER_MS);
  const before = started.length;
  for (let turn = 0; turn < 6; turn++) {
    send("customer");
    send("other");
    await finish();
  }
  expect(started.slice(before).map((what) => what.startsWith("thread-") ? "run" : "customer")).toEqual(["run", "customer", "run", "customer", "run", "customer"]);
});

it("counts what a run waited before a restart", async () => {
  begin("someone");
  event("order");
  await vi.advanceTimersByTimeAsync(RUN_FIRST_AFTER_MS - 60_000);
  line.close();
  manager.close();
  await boot();
  await vi.advanceTimersByTimeAsync(30_000);
  send("early");
  await finish();
  expect(started.at(-1)).toBe("early-1");
  await vi.advanceTimersByTimeAsync(30_000);
  send("late");
  await finish();
  expect(started.at(-1)).toBe("thread-1");
});

it("starts nothing for a bot that was deleted while a run and a customer waited, and frees the line", async () => {
  begin("someone");
  event("order");
  await vi.advanceTimersByTimeAsync(RUN_FIRST_AFTER_MS);
  const customer = send("customer");
  bots.clear();
  manager.removeForBot("scout");
  await finish();
  expect(started).toEqual(["someone"]);
  expect(manager.listRuns().filter((run) => run.status === "queued")).toEqual([]);
  expect(line.has(customer)).toBe(false);
});

it("answers the customer when a cap or a stop of the bot's automations refuses the run whose turn it is", async () => {
  begin("someone");
  const { id } = event("order");
  await vi.advanceTimersByTimeAsync(RUN_FIRST_AFTER_MS);
  send("customer");
  refusal = "The bot reached its limit";
  await finish();
  expect(started).toEqual(["someone", "customer-1"]);
  expect(manager.listRuns().find((run) => run.id === id)?.status).toBe("cancelled");
});

it("does not leave the bot idle for a run or a message that cannot start", async () => {
  begin("someone");
  const { id } = event("order");
  await vi.advanceTimersByTimeAsync(RUN_FIRST_AFTER_MS);
  send("customer");
  await manager.cancelRun(id);
  await finish();
  expect(started).toEqual(["someone", "customer-1"]);

  accepts = false;
  event("another");
  await vi.advanceTimersByTimeAsync(RUN_FIRST_AFTER_MS);
  send("customer");
  await finish();
  expect(started.at(-1)).toBe("thread-1");
});

it("starts the run at once when the only customer before it gives up", async () => {
  begin("someone");
  event("order");
  accepts = false;
  const customer = send("customer");
  await finish();
  expect(started).toEqual(["someone"]);
  line.take(customer);
  await vi.advanceTimersByTimeAsync(1);
  expect(started).toEqual(["someone", "thread-1"]);
});

it("owes no turn to customers who left", async () => {
  begin("someone");
  for (const order of ["one", "two"]) event(order);
  await vi.advanceTimersByTimeAsync(RUN_FIRST_AFTER_MS);
  const customer = send("ann");
  await finish();
  line.take(customer);
  send("bob");
  await finish();
  expect(started.slice(1)).toEqual(["thread-1", "thread-2"]);
});

it("answers a customer as soon as the scheduler finds that the waiting run may not start", async () => {
  let waited = RUN_FIRST_AFTER_MS;
  const alone = createWaitingLine({ placeFree: () => !answering, places: () => 1, now: Date.now, runWaited: () => waited, lookAtRuns: () => { waited = 0; } });
  alone.add({ run: "customer", bot: "scout", subject: "customer", since: Date.now(), allowed: () => true, end() {}, start() { begin("customer"); return true; } });
  await vi.advanceTimersByTimeAsync(1_000);
  alone.close();
  expect(started).toEqual(["customer"]);
});

it("lets customers go on when the scheduler has stopped with a run waiting", async () => {
  begin("someone");
  event("order");
  await vi.advanceTimersByTimeAsync(RUN_FIRST_AFTER_MS);
  send("customer");
  manager.stop();
  await finish();
  expect(started).toEqual(["someone", "customer-1"]);
});
