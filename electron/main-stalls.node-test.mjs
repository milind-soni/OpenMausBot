import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";

import { formatDesktopCrashRecord } from "./diagnostics.mjs";
import { createMainStalls, installMainStalls } from "./main-stalls.mjs";

/** A clock moved by hand: `block` lets the time pass without a beat, as a busy main process does. */
function clock() {
  let at = 0, used = 0, beat = null, next = 0;
  const lines = [];
  const parts = { record: (event) => lines.push(formatDesktopCrashRecord(event)), now: () => at, cpu: () => used,
    setTimer: (run, ms) => { beat = { run, ms }; next = at + ms; return beat; }, clearTimer: () => { beat = null; } };
  return { parts, lines, beating: () => beat !== null,
    block(ms, cpuMs = ms) { at += ms; used += cpuMs; },
    run(ms) { const until = at + ms; if (at >= next) { beat?.run(); next = at + 1_000; } while (beat && next <= until) { at = next; beat.run(); next += 1_000; } at = until; } };
}

test("a block of seconds leaves one line with its length, its processor time and the step", () => {
  const c = clock(), stalls = createMainStalls(c.parts);
  stalls.start();
  c.block(500, 400);
  c.run(5_000);
  assert.deepEqual(c.lines, []);
  const over = stalls.step("files-pass");
  c.block(23_000, 22_000);
  over();
  c.run(3_000);
  assert.deepEqual(c.lines.splice(0), ["event=main-stall ms=22500 cpuMs=22000 steps=files-pass"]);
  c.block(4_000, 10);
  c.run(1_000);
  assert.deepEqual(c.lines, ["event=main-stall ms=3000 cpuMs=10 steps=none"]);
});

test("a step runs until each of its starts has ended", () => {
  const c = clock(), stalls = createMainStalls(c.parts);
  stalls.start();
  const [first, second] = [stalls.step("files-pass"), stalls.step("files-pass")];
  first();
  first();
  c.run(2_000);
  c.block(3_000);
  c.run(1_000);
  second();
  c.run(2_000);
  c.block(3_000);
  c.run(1_000);
  assert.deepEqual(c.lines.map((line) => line.split(" ").at(-1)), ["steps=files-pass", "steps=none"]);
});

test("the stall is kept when the first thing main hears after it is that the app lost the focus", () => {
  const c = clock(), stalls = createMainStalls(c.parts);
  stalls.start();
  c.block(4_000, 5);
  stalls.stop();
  assert.deepEqual(c.lines, ["event=main-stall ms=3000 cpuMs=5 steps=none"]);
  assert.equal(c.beating(), false);
  c.block(60_000);
  stalls.start();
  c.run(2_000);
  assert.equal(c.lines.length, 1);
});

test("one timer while a window has the focus, none in the background, behind the lock screen or asleep", (t) => {
  const app = new EventEmitter(), powerMonitor = new EventEmitter(), timers = new Set();
  t.mock.method(globalThis, "setInterval", (run) => { const timer = { run }; timers.add(timer); return timer; });
  t.mock.method(globalThis, "clearInterval", (timer) => { timers.delete(timer); });
  let focused = false;
  installMainStalls({ app, powerMonitor, record: () => {}, focused: () => focused });
  const after = (from, event) => { from.emit(event); return timers.size; };
  assert.equal(timers.size, 0);
  assert.deepEqual(["focus", "focus", "blur"].map((event) => after(app, `browser-window-${event}`)), [1, 1, 0]);
  assert.deepEqual(["resume", "unlock-screen"].map((event) => after(powerMonitor, event)), [0, 0]);
  focused = true;
  assert.deepEqual(["resume", "suspend", "unlock-screen", "lock-screen"].map((event) => after(powerMonitor, event)), [1, 0, 1, 0]);
});

test("a gap longer than ten minutes is a computer that slept, and an hour holds twenty lines at most", () => {
  const c = clock(), stalls = createMainStalls(c.parts);
  stalls.start();
  c.block(8 * 3_600_000, 10);
  c.run(1_000);
  assert.deepEqual(c.lines, []);
  for (let i = 0; i < 40; i++) { c.block(3_000); c.run(0); }
  assert.equal(c.lines.length, 20);
  c.run(3_600_000);
  c.block(3_000);
  c.run(0);
  assert.equal(c.lines.length, 21);
});

test("the app keeps the record from its start, and its Files passes give their name", () => {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  assert.match(main, /const mainStalls = installMainStalls\(\{ app, powerMonitor, record: recordDesktopEvent, focused: /);
  assert.match(main, /installCloudFiles\(\{[^\n]*\bstep: mainStalls\.step,/);
});

test("a step that is not on the list is left out of the line", () => {
  assert.equal(formatDesktopCrashRecord({ kind: "stall", ms: 2_000, cpuMs: "x", steps: ["/Users/ada/secret", "files-pass"] }), "event=main-stall ms=2000 cpuMs=unknown steps=files-pass");
});
