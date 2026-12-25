import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createRoutineWakeHold, rememberRoutineWake, routineWakeDecision, routineWakeSettings } from "./routine-wake.mjs";

test("the hold is on only when enabled and the server says bots work, or, plugged in, that a routine is due", () => {
  const due = { hold: true, reason: "due", at: 1_700_000_000_000 };
  assert.deepEqual(routineWakeDecision({ enabled: true, onBattery: false, status: due }), { hold: true, reason: "due", at: 1_700_000_000_000 });
  assert.deepEqual(routineWakeDecision({ enabled: true, onBattery: false, status: { hold: true, reason: "running" } }), { hold: true, reason: "running", at: null });
  assert.deepEqual(routineWakeDecision({ enabled: true, onBattery: false, status: { hold: false } }), { hold: false, reason: "idle", at: null });
  assert.deepEqual(routineWakeDecision({ enabled: true, onBattery: false, status: null }), { hold: false, reason: "idle", at: null });
  assert.deepEqual(routineWakeDecision({ enabled: true, onBattery: true, status: due }), { hold: false, reason: "battery", at: null });
  assert.deepEqual(routineWakeDecision({ enabled: true, onBattery: true, status: { hold: true, reason: "running" } }), { hold: true, reason: "running", at: null });
  assert.deepEqual(routineWakeDecision({ enabled: false, onBattery: false, status: { hold: true, reason: "running" } }), { hold: false, reason: "off", at: null });
  assert.deepEqual(routineWakeDecision({ enabled: false, onBattery: false, status: due }), { hold: false, reason: "off", at: null });
});

test("the toggle is on until switched off, and survives a reread", () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-routine-wake-"));
  try {
    assert.deepEqual(routineWakeSettings(dir), { keepAwake: true });
    rememberRoutineWake(dir, false);
    assert.deepEqual(routineWakeSettings(dir), { keepAwake: false });
    rememberRoutineWake(dir, true);
    assert.deepEqual(routineWakeSettings(dir), { keepAwake: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one assertion is taken while a hold is warranted and released when it is not, or on stop", async () => {
  const calls = [];
  let nextId = 1;
  const started = new Set();
  const blocker = {
    start(type) { const id = nextId++; started.add(id); calls.push(["start", type, id]); return id; },
    stop(id) { started.delete(id); calls.push(["stop", id]); },
    isStarted: (id) => started.has(id),
  };
  let status = { hold: true, reason: "due", at: 42 };
  let onBattery = false;
  let keepAwake = true;
  const hold = createRoutineWakeHold({
    fetchStatus: async () => status,
    isOnBattery: () => onBattery,
    blocker,
    settings: () => ({ keepAwake }),
    log() {},
    pollMs: 60_000,
  });

  assert.deepEqual(await hold.poll(), { hold: true, reason: "due", at: 42, keepAwake: true, onBattery: false });
  assert.equal(hold.holding(), true);
  await hold.poll();
  assert.deepEqual(calls, [["start", "prevent-app-suspension", 1]]);

  started.delete(1);
  assert.equal(hold.holding(), false);
  await hold.poll();
  assert.deepEqual(calls.at(-1), ["start", "prevent-app-suspension", 2]);

  onBattery = true;
  assert.equal((await hold.poll()).reason, "battery");
  assert.equal(hold.holding(), false);
  onBattery = false;
  await hold.poll();
  assert.equal(hold.holding(), true);

  status = { hold: true, reason: "running" };
  keepAwake = false;
  assert.equal((await hold.poll()).reason, "off");
  assert.equal(hold.holding(), false);

  keepAwake = true;
  await hold.poll();
  assert.equal(hold.holding(), true);
  hold.stop();
  assert.equal(hold.holding(), false);
  assert.deepEqual(calls.at(-1), ["stop", 4]);
});

test("a status request pending at stop cannot reacquire a hold", async () => {
  const { promise, resolve } = Promise.withResolvers();
  const hold = createRoutineWakeHold({
    fetchStatus: () => promise,
    isOnBattery: () => false,
    blocker: { start: () => assert.fail("a stopped poll acquired a hold") },
    settings: () => ({ keepAwake: true }),
  });
  const pending = hold.poll();
  hold.stop();
  resolve({ hold: true, reason: "running" });
  assert.equal((await pending).reason, "stopped");
  assert.equal(hold.holding(), false);
});

const WORKING = { hold: true, reason: "running" };
const IDLE = { hold: false };
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** The hold on a clock the test moves: `pass` runs the timers due by then and lets their polls answer. */
function rig(t, options = {}) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const started = new Set();
  const calls = [];
  const logs = [];
  let clock = 0;
  const world = { status: IDLE, onBattery: false, keepAwake: true, unreachable: false, asked: 0, ...options };
  const blocker = {
    start(type) { const id = calls.filter(([call]) => call === "start").length + 1; calls.push(["start", id]); assert.equal(type, "prevent-app-suspension"); if (!world.refused) started.add(id); return id; },
    stop(id) { calls.push(["stop", id]); started.delete(id); },
    isStarted: (id) => started.has(id),
  };
  const hold = createRoutineWakeHold({
    fetchStatus: async () => {
      world.asked++;
      if (world.unreachable) throw new Error("ECONNREFUSED");
      return world.status;
    },
    isOnBattery: () => world.onBattery,
    blocker,
    settings: () => ({ keepAwake: world.keepAwake }),
    log: (line) => logs.push(line),
    now: () => clock,
  });
  t.after(() => hold.stop());
  const pass = async (ms) => {
    for (let left = ms; left > 0; left -= 1_000) {
      clock += Math.min(left, 1_000);
      t.mock.timers.tick(Math.min(left, 1_000));
      await settle();
    }
  };
  const tell = async (status) => {
    world.status = status;
    assert.equal(hold.receive({ type: "openmausbot:work-changed" }), true);
    await settle();
  };
  return { world, hold, calls, logs, pass, tell, async start() { hold.start(); await settle(); } };
}

test("the server's word that a bot started takes the hold at once, not at the next look", async (t) => {
  const { hold, tell, start, calls } = rig(t);
  await start();
  assert.equal(hold.holding(), false);
  await tell(WORKING);
  assert.equal(hold.holding(), true);
  assert.deepEqual(calls, [["start", 1]]);
  assert.equal(hold.receive({ type: "openmausbot:tailnet-share" }), false);
  assert.equal(hold.receive(undefined), false);
});

test("the hold outlasts the work by a minute, and work that starts within it keeps the same hold", async (t) => {
  const { hold, tell, pass, start, calls } = rig(t);
  await start();
  await tell(WORKING);
  await tell(IDLE);
  await pass(50_000);
  assert.deepEqual([hold.holding(), hold.state().hold, hold.state().reason], [true, true, "finishing"]);
  await tell(WORKING);
  await pass(5 * 60_000);
  assert.deepEqual(calls, [["start", 1]]);

  await tell(IDLE);
  await pass(58_000);
  assert.equal(hold.holding(), true);
  await pass(4_000);
  assert.equal(hold.holding(), false);
  assert.deepEqual(calls, [["start", 1], ["stop", 1]]);
  assert.equal(hold.state().reason, "idle");
});

test("work holds on battery and keeps its minute there; an automation due soon holds on power only", async (t) => {
  const { world, hold, tell, pass, start } = rig(t, { onBattery: true });
  const due = { hold: true, reason: "due", at: 42 };
  await start();
  await tell(due);
  assert.equal(hold.holding(), false);
  await tell(WORKING);
  assert.equal(hold.holding(), true);
  await tell(due);
  assert.equal(hold.holding(), true);
  await pass(62_000);
  assert.deepEqual([hold.holding(), hold.state().reason], [false, "battery"]);

  world.onBattery = false;
  await pass(60_000);
  assert.deepEqual([hold.holding(), hold.state().reason], [true, "due"]);
  world.onBattery = true;
  await pass(60_000);
  assert.equal(hold.holding(), false);
});

test("the switch off never holds, and lets go at once", async (t) => {
  const { world, hold, tell, start, calls } = rig(t, { keepAwake: false });
  await start();
  await tell(WORKING);
  assert.deepEqual(calls, []);
  world.keepAwake = true;
  await hold.poll();
  assert.equal(hold.holding(), true);
  world.keepAwake = false;
  assert.equal((await hold.poll()).reason, "off");
  assert.equal(hold.holding(), false);
});

test("one failed look keeps the hold; a server that stays unreachable loses it after the minute", async (t) => {
  const { world, hold, tell, pass, start, calls } = rig(t);
  await start();
  await tell(WORKING);
  world.unreachable = true;
  await hold.poll();
  world.unreachable = false;
  await pass(3 * 60_000);
  assert.deepEqual(calls, [["start", 1]]);
  world.unreachable = true;
  await pass(3 * 60_000);
  assert.equal(hold.holding(), false);
  assert.deepEqual(calls, [["start", 1], ["stop", 1]]);
});

test("quitting, or the server's end, lets go at once, in the last minute too, and nothing takes the hold again", async (t) => {
  const { world, hold, tell, pass, start, calls } = rig(t);
  await start();
  await tell(WORKING);
  await tell(IDLE);
  hold.stop();
  assert.equal(hold.holding(), false);
  const asked = world.asked;
  await tell(WORKING);
  await pass(5 * 60_000);
  assert.equal(world.asked, asked);
  assert.deepEqual(calls, [["start", 1], ["stop", 1]]);
});

test("an answer that arrives after a newer one is dropped", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const answers = [];
  const started = new Set();
  const hold = createRoutineWakeHold({
    fetchStatus: () => new Promise((resolve) => answers.push(resolve)),
    isOnBattery: () => false,
    blocker: { start: () => { started.add(1); return 1; }, stop: (id) => started.delete(id), isStarted: (id) => started.has(id) },
    settings: () => ({ keepAwake: true }),
  });
  const older = hold.poll();
  const newer = hold.poll();
  await settle();
  answers[1](WORKING);
  await newer;
  answers[0](IDLE);
  await older;
  assert.deepEqual([hold.holding(), hold.state().reason], [true, "running"]);
  hold.stop();
});

test("a computer that refuses the hold is asked again ever more rarely, and logged once", async (t) => {
  const { world, hold, tell, pass, start, calls, logs } = rig(t, { refused: true });
  await start();
  await tell(WORKING);
  await pass(60 * 60_000);
  assert.ok(calls.length >= 6 && calls.length <= 12, `${calls.length} tries in an hour`);
  assert.equal(logs.length, 1);
  world.refused = false;
  await pass(11 * 60_000);
  assert.equal(hold.holding(), true);
});

test("short turns on a computer that refuses the hold do not each ask and log", async (t) => {
  const { tell, pass, start, calls, logs } = rig(t, { refused: true });
  await start();
  for (let turn = 0; turn < 60; turn++) {
    await tell(WORKING);
    await pass(20_000);
    await tell(IDLE);
    await pass(40_000);
  }
  assert.ok(calls.length >= 6 && calls.length <= 12, `${calls.length} tries in an hour`);
  assert.equal(logs.length, 1);
});
