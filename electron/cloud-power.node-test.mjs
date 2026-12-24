import assert from "node:assert/strict";
import test from "node:test";
import { ASLEEP_HOLD_MS, CONFIRM_FRESH_MS, CONFIRM_RETRY_MS, CloudAsleepError, SIGNED_IN_MS, WAKING_SHOWN_AFTER_MS, WAKING_SIGNED_IN_MS, asleepAnswer, asleepResponse, confirmedAwake, createCloudPowerGate, openSleepingCloud } from "./cloud-power.mjs";

const AT = 1_792_355_000_000;
function clockTimers() {
  const pending = new Set();
  return {
    pending,
    setTimer: (work, ms) => { const timer = { work, ms }; pending.add(timer); return timer; },
    clearTimer: timer => pending.delete(timer),
    fire: () => { for (const timer of Array.from(pending)) { pending.delete(timer); timer.work(); } },
  };
}

test("without the Admin's cloud.power nothing is ever asleep, and nothing waits", async () => {
  const gate = createCloudPowerGate();
  assert.equal(gate.asleep(), false);
  assert.equal(gate.awaiting(), false);
  assert.equal(gate.signal().aborted, false);
  await gate.wait();
  gate.changed();
  gate.woke();
  assert.equal(gate.asleep(), false);
});

test("asleep while the Admin says so; work held open is cut and waiting work resumes once it is awake or waking", async () => {
  let power = { state: "awake", since: AT, sleeps: true };
  let wanted = true;
  const gate = createCloudPowerGate({ power: () => power, wanted: () => wanted });
  assert.equal(gate.asleep(), false);
  const held = gate.signal();
  power = { state: "asleep", since: AT + 1, sleeps: true };
  gate.changed();
  assert.equal(gate.asleep(), true);
  assert.equal(gate.awaiting(), true);
  wanted = false;
  assert.equal(gate.awaiting(), false, "the session is read faster only while Files or lending waits");
  assert.ok(held.aborted);
  assert.ok(held.reason instanceof CloudAsleepError);
  let resumed = false;
  const waiting = gate.wait().then(() => { resumed = true; });
  gate.changed();
  await new Promise(setImmediate);
  assert.equal(resumed, false);
  power = { state: "waking", since: AT + 2, sleeps: true };
  gate.changed();
  await waiting;
  assert.equal(resumed, true);
  assert.equal(gate.signal().aborted, false, "a fresh signal for the next held call");
});

test("a call answered asleep holds work until the Admin reports a new power state, the person opens My Cloud, or the sleep never came", async () => {
  let power = { state: "awake", since: AT, sleeps: true }, now = AT + 10_000;
  const timers = clockTimers();
  const gate = createCloudPowerGate({ power: () => power, now: () => now, ...timers });
  gate.hold();
  assert.equal(gate.asleep(), true);
  gate.changed();
  assert.equal(gate.asleep(), true, "the same awake word as before the answer is not a wake");
  power = { state: "asleep", since: AT + 20_000, sleeps: true };
  assert.equal(gate.asleep(), true);
  power = { state: "awake", since: AT + 30_000, sleeps: true };
  assert.equal(gate.asleep(), false);

  power = { state: "awake", since: AT + 30_000, sleeps: true };
  gate.hold();
  assert.equal(gate.asleep(), true);
  gate.woke();
  assert.equal(gate.asleep(), false);

  gate.hold();
  const waiting = gate.wait();
  now += ASLEEP_HOLD_MS;
  timers.fire();
  await waiting;
  assert.equal(gate.asleep(), false);

  const quiet = createCloudPowerGate({ now: () => now, ...clockTimers() });
  quiet.hold();
  assert.equal(quiet.asleep(), true, "a home on a plan the Admin says nothing about is held too, until the hold runs out");
  now += ASLEEP_HOLD_MS;
  assert.equal(quiet.asleep(), false);
});

test("waiting ends when its own work is cancelled", async () => {
  const gate = createCloudPowerGate({ power: () => ({ state: "asleep", since: AT, sleeps: true }) });
  const stop = new AbortController();
  const waiting = gate.wait(stop.signal);
  stop.abort();
  await waiting;
  await gate.wait(stop.signal);
});

test("only a 503 that says asleep is My Cloud going to sleep", () => {
  const answer = (status, headers = {}) => new Response(null, { status, headers });
  assert.equal(asleepAnswer(answer(503, { "x-omb-cloud-power": "asleep" })), true);
  assert.equal(asleepAnswer(answer(503)), false);
  assert.equal(asleepAnswer(answer(503, { "x-omb-cloud-power": "awake" })), false);
  assert.equal(asleepAnswer(answer(200, { "x-omb-cloud-power": "asleep" })), false);
  assert.equal(asleepAnswer({ status: 503 }), false);
  assert.equal(asleepAnswer(null), false);
});

test("opening My Cloud: as before without power; a sleeping one is woken first and given 30 s to answer", async () => {
  const calls = [];
  const signedIn = async ms => { calls.push(["signed-in", ms]); return true; };
  const wake = async () => { calls.push(["wake"]); return "awake"; };
  const waking = on => calls.push(["waking", on]);
  assert.equal(await openSleepingCloud({ power: null, wake, signedIn, waking }), true);
  assert.equal(await openSleepingCloud({ power: { state: "awake", since: AT, sleeps: true }, wake, signedIn, waking }), true);
  assert.deepEqual(calls, [["signed-in", SIGNED_IN_MS], ["signed-in", SIGNED_IN_MS]]);
  calls.length = 0;
  const timers = clockTimers();
  assert.equal(await openSleepingCloud({ power: { state: "asleep", since: AT, sleeps: true }, wake, signedIn, waking, ...timers }), true);
  assert.deepEqual(calls, [["wake"], ["signed-in", WAKING_SIGNED_IN_MS]], "a quick wake shows no waking state");
  assert.equal(timers.pending.size, 0);
});

test("a slow wake says so after a moment and stops saying it when done, even when the Admin can't be reached", async () => {
  const calls = [];
  const timers = clockTimers();
  let finish;
  const opening = openSleepingCloud({
    power: { state: "asleep", since: AT, sleeps: true }, ...timers,
    wake: () => new Promise((resolve, reject) => { finish = () => reject(new Error("offline")); }),
    signedIn: async ms => { calls.push(["signed-in", ms]); return false; },
    waking: on => calls.push(["waking", on]),
  });
  await new Promise(setImmediate);
  assert.deepEqual([...timers.pending].map(timer => timer.ms), [WAKING_SHOWN_AFTER_MS]);
  timers.fire();
  finish();
  assert.equal(await opening, false);
  assert.deepEqual(calls, [["waking", true], ["signed-in", WAKING_SIGNED_IN_MS], ["waking", false]]);
});

/** The Admin's session as the gate reads it: `said` is what the Admin answers on the next read (null: no answer). */
function session(now, first = { state: "awake", since: AT, sleeps: true }) {
  const s = { word: first, verifiedAt: now(), reads: 0, said: undefined };
  s.read = { verifiedAt: () => s.verifiedAt, refresh: async () => { s.reads++; if (s.said === null) throw new Error("offline"); if (s.said !== undefined) s.word = s.said; s.verifiedAt = now(); } };
  return s;
}

test("background work calls a sleeping-plan Cloud only on a fresh awake: the Admin's last word is read again when it is old", async () => {
  let now = AT;
  const s = session(() => now);
  const ask = (proved = false) => confirmedAwake({ word: () => s.word, read: s.read, proved, now: () => now });
  assert.equal(await ask(), true, "a word read a moment ago");
  assert.equal(s.reads, 0);
  now += CONFIRM_FRESH_MS;
  assert.equal(await ask(true), true, "the Cloud itself answered a second ago, or a call to it is open");
  assert.equal(s.reads, 0);
  s.said = { state: "asleep", since: AT + 1, sleeps: true };
  assert.equal(await ask(), false, "the Admin put it to sleep since its last word");
  assert.equal(s.reads, 1);
  assert.equal(await ask(), false, "asleep: not read again, nothing to confirm");
  assert.equal(s.reads, 1);
  s.word = { state: "awake", since: AT + 2, sleeps: true };
  now += CONFIRM_FRESH_MS;
  s.said = null;
  assert.equal(await ask(), false, "a read that fails confirms nothing");
  s.said = { state: "waking", since: AT + 3, sleeps: true };
  now += CONFIRM_FRESH_MS;
  assert.equal(await ask(), false, "waking is not awake yet");
  assert.equal(await confirmedAwake({ word: () => null, read: s.read, now: () => now }), true, "a plan that doesn't sleep is never held back");
  s.word = { state: "awake", since: AT + 4, sleeps: true };
  s.said = undefined;
  now += CONFIRM_FRESH_MS;
  const reads = s.reads;
  s.read.failingUntil = () => now + 60_000;
  assert.equal(await ask(), false, "the account waits after failed reads: no read of its own here");
  assert.equal(s.reads, reads);
  delete s.read.failingUntil;
  assert.equal(await confirmedAwake({ word: () => ({ state: "awake", since: AT, sleeps: true }), now: () => now + 10 * 60_000 }), true, "without the session to read, the last word decides, as before");
});

test("a read of the session that never ends confirms nothing, after a few seconds at most", async () => {
  const timers = clockTimers();
  let now = AT + CONFIRM_FRESH_MS;
  const asking = confirmedAwake({ word: () => ({ state: "awake", since: AT, sleeps: true }), read: { verifiedAt: () => AT, refresh: () => new Promise(() => {}) }, now: () => now, ...timers });
  await new Promise(setImmediate);
  timers.fire();
  assert.equal(await asking, false);
});

test("with the session to read, a hold ends only on a fresh word; a read that fails keeps it and looks again later", async () => {
  let now = AT;
  const timers = clockTimers();
  const s = session(() => now);
  const gate = createCloudPowerGate({ power: () => s.word, read: s.read, now: () => now, ...timers });
  gate.hold();
  now += ASLEEP_HOLD_MS;
  assert.equal(gate.asleep(), true, "time alone never ends it: the Cloud may be asleep for real by now");
  s.said = null;
  timers.fire();
  for (let i = 0; i < 3; i++) await new Promise(setImmediate);
  assert.equal(gate.asleep(), true, "the Admin didn't answer: still held");
  assert.deepEqual([...timers.pending].map(timer => timer.ms), [CONFIRM_RETRY_MS]);
  s.said = { state: "asleep", since: AT + 5, sleeps: true };
  now += CONFIRM_RETRY_MS;
  timers.fire();
  for (let i = 0; i < 3; i++) await new Promise(setImmediate);
  assert.equal(gate.asleep(), true, "the Admin says asleep: quiet by its word now, the hold is done");
  assert.equal(timers.pending.size, 0);
  assert.equal(await gate.awakeNow(), false);
  s.word = { state: "awake", since: AT + 9, sleeps: true };
  s.verifiedAt = now;
  gate.changed();
  assert.equal(gate.asleep(), false);
  assert.equal(await gate.awakeNow(), true);
  now += CONFIRM_FRESH_MS;
  gate.answered();
  assert.equal(await gate.awakeNow(), true, "My Cloud answered this app just now");
  now += CONFIRM_FRESH_MS;
  assert.equal(gate.vouched(), false);
  const end = gate.opened();
  now += 10 * 60_000;
  assert.equal(gate.vouched(), true, "a call held open on it proves it awake");
  assert.equal(await gate.awakeNow(), true);
  end();
  assert.equal(gate.vouched(), false);
  assert.equal(s.reads, 2);
});

test("waitAwake waits out a word it can't confirm without spinning, and resumes on a fresh awake", async () => {
  let now = AT + CONFIRM_FRESH_MS;
  const timers = clockTimers();
  const s = session(() => now);
  s.verifiedAt = AT;
  s.said = null;
  const gate = createCloudPowerGate({ power: () => s.word, read: s.read, now: () => now, ...timers });
  let done = false;
  const waiting = gate.waitAwake().then(() => { done = true; });
  for (let i = 0; i < 5; i++) await new Promise(setImmediate);
  assert.equal(done, false);
  assert.equal(s.reads, 1, "one read, then a pause");
  assert.deepEqual([...timers.pending].map(timer => timer.ms), [CONFIRM_RETRY_MS]);
  s.said = undefined;
  now += CONFIRM_RETRY_MS;
  timers.fire();
  await waiting;
  assert.equal(done, true);
  const stop = new AbortController();
  s.word = { state: "asleep", since: AT + 1, sleeps: true };
  const parked = gate.waitAwake(stop.signal);
  stop.abort();
  await parked;
});

test("the answer a call gets when its Cloud may be asleep is the Cloud's own going-to-sleep answer", async () => {
  const answer = asleepResponse();
  assert.equal(asleepAnswer(answer), true);
  assert.deepEqual(await answer.json(), { error: "asleep" });
});
