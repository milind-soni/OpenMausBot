import assert from "node:assert/strict";
import { join } from "node:path";
import { mock } from "node:test";
import { setImmediate } from "node:timers/promises";

import { TICK_EVERY_MS } from "../cache-sweep/limits.ts";
import { createCacheSweeper, volumeOf } from "../cache-sweep/sweeper.ts";

const [dir, mode] = process.argv.slice(2);
assert.ok(dir);
assert.ok(mode);
const room = { total: 100, free: 100 };
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};
const gates = [deferred(), deferred(), deferred()];
const logged = deferred();
const failure = new Error("fixture volume failure");
let calls = 0;
const made = createCacheSweeper({
  dataDir: dir, home: dir, env: { OMB_CLOUD_ROLE: "home", OMB_CACHE_SWEEP: "on" },
  tools: () => false, audienceHomes: () => [], keep: () => [], supported: () => true,
  volume: async () => {
    const index = calls++;
    if (mode === "queue") {
      await gates[index]?.promise;
      if (index === 0) throw failure;
    } else if (index === 0) {
      return volumeOf(join(dir, "missing-volume"));
    }
    return room;
  },
  log: (line) => {
    if (line.startsWith("cache sweep failed:")) {
      assert.match(line, /ENOENT/);
      logged.resolve();
    }
  },
});

if (mode === "timer") {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    made.start(() => false);
    mock.timers.tick(TICK_EVERY_MS);
    await logged.promise;
    await setImmediate();
  } finally {
    made.stop();
    mock.timers.reset();
  }
} else if (mode === "queue") {
  const first = made.emergency();
  const rejected = assert.rejects(first, (error) => error === failure);
  const second = made.emergency();
  await setImmediate();
  assert.equal(calls, 1);
  gates[0]!.resolve();
  await rejected;
  await setImmediate();
  assert.equal(calls, 2);
  const third = made.emergency();
  await setImmediate();
  assert.equal(calls, 2);
  gates[1]!.resolve();
  assert.deepEqual(await second, { skipped: "room" });
  await setImmediate();
  assert.equal(calls, 3);
  gates[2]!.resolve();
  assert.deepEqual(await third, { skipped: "room" });
  await setImmediate();
} else {
  assert.ok(mode === "sweep" || mode === "emergency" || mode === "tick");
  made.start(() => false);
  made.stop();
  await assert.rejects(made[mode](), { code: "ENOENT" });
  await setImmediate();
}
assert.deepEqual(await made.emergency(), { skipped: "room" });
await setImmediate();
console.log("fixture survived and recovered");
