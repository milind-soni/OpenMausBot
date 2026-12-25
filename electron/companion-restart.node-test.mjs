import test from "node:test";
import assert from "node:assert/strict";
import { COMPANION_RESTART_DELAYS_MS, restartCompanionWithBackoff } from "./companion-restart.mjs";

const instantSleep = () => Promise.resolve();

test("restart delays are capped and ordered", () => {
  assert.deepEqual(COMPANION_RESTART_DELAYS_MS, [5_000, 15_000, 30_000, 60_000]);
});

test("restarts until one succeeds, reporting each attempt", async () => {
  const logs = [];
  let attempts = 0;
  const state = await restartCompanionWithBackoff({
    restart: () => {
      attempts += 1;
      if (attempts < 3) throw new Error("boom");
      return { running: true };
    },
    wanted: () => true,
    log: (m) => logs.push(m),
    sleep: instantSleep,
  });
  assert.equal(attempts, 3);
  assert.deepEqual(state, { running: true });
  assert.equal(logs.filter((m) => m.includes("trying again")).length, 3);
});

test("gives up after the last delay and stops attempting", async () => {
  let attempts = 0;
  const logs = [];
  const state = await restartCompanionWithBackoff({
    restart: () => {
      attempts += 1;
      throw new Error("still down");
    },
    wanted: () => true,
    log: (m) => logs.push(m),
    sleep: instantSleep,
  });
  assert.equal(attempts, COMPANION_RESTART_DELAYS_MS.length);
  assert.equal(state, null);
  assert.ok(logs.some((m) => m.includes("giving up")));
});

test("stops restarting once the companion is no longer wanted", async () => {
  const logs = [];
  let attempts = 0;
  const state = await restartCompanionWithBackoff({
    restart: () => {
      attempts += 1;
      throw new Error("still down");
    },
    wanted: () => attempts === 0,
    log: (m) => logs.push(m),
    sleep: instantSleep,
  });
  assert.equal(attempts, 1);
  assert.equal(state, null);
  assert.ok(logs.some((m) => m.includes("no longer wanted")));
});

test("checks wanted before the first attempt", async () => {
  let attempts = 0;
  const state = await restartCompanionWithBackoff({
    restart: () => {
      attempts += 1;
      return { running: true };
    },
    wanted: () => false,
    sleep: instantSleep,
  });
  assert.equal(attempts, 0);
  assert.equal(state, null);
});
