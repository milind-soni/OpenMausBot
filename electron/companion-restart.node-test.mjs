import test from "node:test";
import assert from "node:assert/strict";
import { COMPANION_HEALTHY_MS, COMPANION_RESTART_DELAYS_MS, createCompanionRecovery } from "./companion-restart.mjs";

const crash = { expected: false, pid: 41, uptimeMs: 1_000 };
const running = { enabled: true };

/** A recovery whose timers fire only when the test says so. `starts` holds one answer per attempt. */
function rig({ starts = [], wanted = () => true } = {}) {
  const seen = { delays: [], starts: 0, down: 0, restarted: 0, settled: 0, logs: [] };
  let pending = null;
  const recovery = createCompanionRecovery({
    start: () => {
      seen.starts += 1;
      const answer = starts.length > 1 ? starts.shift() : starts[0] ?? running;
      return typeof answer === "function" ? answer() : Promise.resolve(answer);
    },
    wanted,
    down: () => (seen.down += 1),
    restarted: () => (seen.restarted += 1),
    settled: () => (seen.settled += 1),
    log: (line) => seen.logs.push(line),
    setTimer: (run, ms) => {
      assert.equal(pending, null, "one restart waits at a time");
      seen.delays.push(ms);
      return (pending = { run });
    },
    clearTimer: (timer) => {
      if (pending === timer) pending = null;
    },
  });
  /** Lets the wait run out, and the attempt it starts finish. */
  const elapse = async () => {
    const due = pending;
    pending = null;
    due?.run();
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  return { recovery, seen, elapse, waiting: () => pending !== null, gaveUp: () => seen.logs.some((line) => line.includes("giving up")) };
}

test("the waits grow, and a normal stop never starts one", () => {
  assert.deepEqual([...COMPANION_RESTART_DELAYS_MS], [5_000, 15_000, 30_000, 60_000]);
  const { recovery, seen, waiting } = rig();
  recovery.exited({ expected: true, pid: 41, uptimeMs: 1_000 });
  assert.equal(waiting(), false);
  assert.equal(recovery.active, false);
  assert.deepEqual([seen.down, seen.settled], [0, 0]);
});

test("a crash is followed by one restart, active until it is running again", async () => {
  const { recovery, seen, elapse } = rig();
  recovery.exited(crash);
  assert.deepEqual([seen.down, seen.settled, seen.starts, recovery.active], [1, 1, 0, true]);
  await elapse();
  assert.deepEqual([seen.starts, seen.restarted, seen.settled, recovery.active], [1, 1, 2, false]);
  assert.deepEqual(seen.delays, [5_000]);
});

test("a companion that dies soon after every restart runs out of attempts", async () => {
  const { recovery, seen, elapse, waiting, gaveUp } = rig();
  for (let i = 0; i < COMPANION_RESTART_DELAYS_MS.length; i++) {
    recovery.exited(crash);
    await elapse();
  }
  assert.deepEqual(seen.delays, [...COMPANION_RESTART_DELAYS_MS]);
  assert.equal(gaveUp(), false);
  recovery.exited(crash);
  assert.equal(gaveUp(), true);
  assert.deepEqual([waiting(), recovery.active, seen.starts], [false, false, COMPANION_RESTART_DELAYS_MS.length]);
  assert.equal(seen.settled, 2 * COMPANION_RESTART_DELAYS_MS.length + 1);
});

test("a companion that ran well before it died starts again at the first wait", async () => {
  const { recovery, seen, elapse } = rig();
  for (const uptimeMs of [1_000, 1_000, COMPANION_HEALTHY_MS - 1, COMPANION_HEALTHY_MS, 1_000]) {
    recovery.exited({ ...crash, uptimeMs });
    await elapse();
  }
  assert.deepEqual(seen.delays, [5_000, 15_000, 30_000, 5_000, 15_000]);
});

test("restarts that fail count too, and the last one gives up", async () => {
  const { recovery, seen, elapse, waiting, gaveUp } = rig({ starts: [{ enabled: false, error: "port in use" }] });
  recovery.exited(crash);
  for (let i = 0; i < COMPANION_RESTART_DELAYS_MS.length; i++) await elapse();
  assert.deepEqual(seen.delays, [...COMPANION_RESTART_DELAYS_MS]);
  assert.deepEqual([gaveUp(), waiting(), recovery.active, seen.restarted], [true, false, false, 0]);
  assert.ok(seen.logs.includes("companion restart failed: port in use"));
});

test("a restart that policy refuses is not tried again", async () => {
  const { recovery, seen, elapse, waiting } = rig({ starts: [() => Promise.reject(new Error("turned off by your team"))] });
  recovery.exited(crash);
  await elapse();
  assert.deepEqual([seen.starts, waiting(), recovery.active, seen.settled], [1, false, false, 2]);
  assert.ok(seen.logs.some((line) => line.endsWith("not allowed: turned off by your team")));
});

test("nothing starts once it is not wanted, at the crash or when the wait is over", async () => {
  let wanted = false;
  const { recovery, seen, elapse, waiting } = rig({ wanted: () => wanted });
  recovery.exited(crash);
  assert.deepEqual([waiting(), recovery.active, seen.down, seen.settled], [false, false, 1, 1]);
  wanted = true;
  recovery.exited(crash);
  assert.equal(waiting(), true);
  wanted = false;
  await elapse();
  assert.deepEqual([seen.starts, recovery.active, seen.settled], [0, false, 3]);
});

test("cancelling a waiting restart ends it, and the next crash has every attempt again", async () => {
  const { recovery, seen, elapse, waiting } = rig();
  recovery.exited(crash);
  await elapse();
  recovery.exited(crash);
  recovery.cancel();
  assert.deepEqual([waiting(), recovery.active], [false, false]);
  await elapse();
  assert.equal(seen.starts, 1);
  recovery.exited(crash);
  assert.deepEqual(seen.delays, [5_000, 15_000, 5_000]);
});

test("a restart under way when the person decides is no longer followed up", async () => {
  let finish;
  const { recovery, seen, elapse, waiting } = rig({ starts: [() => new Promise((resolve) => (finish = resolve))] });
  recovery.exited(crash);
  await elapse();
  assert.equal(recovery.active, true);
  recovery.cancel();
  assert.equal(recovery.active, false);
  finish({ enabled: false });
  await elapse();
  assert.deepEqual([waiting(), seen.restarted, seen.settled], [false, 0, 1]);
});

test("a companion that dies while its restart is still finishing is counted once", async () => {
  let finish;
  const { recovery, seen, elapse, waiting } = rig({ starts: [() => new Promise((resolve) => (finish = resolve)), running] });
  recovery.exited(crash);
  await elapse();
  recovery.exited(crash);
  assert.equal(waiting(), true);
  finish({ enabled: false });
  await Promise.resolve();
  await elapse();
  assert.deepEqual(seen.delays, [5_000, 15_000]);
  assert.deepEqual([seen.starts, seen.restarted, recovery.active], [2, 1, false]);
});
