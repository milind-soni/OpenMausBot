import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import test from "node:test";

import { createCompanionKeepAwake, createKeepAwakeBlocker, reachableForKeepAwake } from "./keep-awake.mjs";

test("Keep this computer awake applies while the phone link runs or the person's other computers may open this one", () => {
  assert.equal(reachableForKeepAwake({ enabled: true }, { on: false }), true);
  assert.equal(reachableForKeepAwake({ enabled: false }, { on: true }), true, "the share alone: nothing paired, the phone link asleep");
  assert.equal(reachableForKeepAwake({ enabled: true, error: "port in use" }, { on: true }), true);
  assert.equal(reachableForKeepAwake({ enabled: true, error: "port in use" }, { on: false }), false);
  assert.equal(reachableForKeepAwake({ enabled: false }, { on: false }), false);
  assert.equal(reachableForKeepAwake({ enabled: false }, undefined), false);
});

test("desktop keep-awake routes all three owners through the platform blocker", () => {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  assert.deepEqual(main.match(/\b(?:powerSaveBlocker\s*\.\s*start\s*\(|blocker\s*:\s*powerSaveBlocker\b)/g) ?? [], []);
  assert.match(main, /const keepAwakeBlocker = createKeepAwakeBlocker\(/);
  assert.match(main, /createCompanionKeepAwake\(keepAwakeBlocker\)/);
  const routineOptions = main.match(/^const routineWake = createRoutineWakeHold\(\{([\s\S]*?)^\}\);/m)?.[1] ?? "";
  assert.match(routineOptions, /\bblocker: keepAwakeBlocker\b/);
  assert.match(main, /installAlwaysOnHome\(\{[^\n]*\bblocker: keepAwakeBlocker\b/);
});

const blockerType = "prevent-app-suspension";

function linuxFixture() {
  const children = [];
  const logs = [];
  const blocker = createKeepAwakeBlocker({
    platform: "linux",
    exists: (file) => file === "/usr/bin/systemd-inhibit",
    electronBlocker: {
      start: () => assert.fail("Linux called Electron start"),
      isStarted: () => assert.fail("Linux called Electron isStarted"),
      stop: () => assert.fail("Linux called Electron stop"),
    },
    launch(file, args, options) {
      assert.equal(file, "/usr/bin/systemd-inhibit");
      assert.deepEqual(args, [
        "--what=sleep", "--mode=block", "--who=OpenMausBot", "--why=Keep this computer awake",
        "--no-ask-password", "--", "/usr/bin/cat",
      ]);
      assert.deepEqual(options.stdio, ["pipe", "ignore", "ignore"]);
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      children.push(child);
      return child;
    },
    log: (message) => logs.push(message),
  });
  return { blocker, children, logs };
}

test("Linux holds sleep independently for each owner and closes only its own pipe on release", () => {
  const { blocker, children, logs } = linuxFixture();
  const first = blocker.start(blockerType);
  const second = blocker.start(blockerType);
  assert.notEqual(first, second);
  assert.equal(children.length, 2);
  assert.equal(blocker.isStarted(first), true);
  assert.equal(blocker.isStarted(second), true);

  blocker.stop(first);
  blocker.stop(first);
  children[0].emit("exit", 0, null);
  assert.equal(children[0].stdin.writableEnded, true);
  assert.equal(blocker.isStarted(first), false);
  assert.equal(children[1].stdin.writableEnded, false);
  assert.equal(blocker.isStarted(second), true);

  blocker.stop(second);
  children[1].emit("exit", 0, null);
  assert.equal(children[1].stdin.writableEnded, true);
  assert.equal(blocker.isStarted(second), false);
  assert.deepEqual(logs, []);
});

test("a Linux spawn error retires the failed ID and leaves the other hold active", () => {
  const { blocker, children, logs } = linuxFixture();
  const failed = blocker.start(blockerType);
  const active = blocker.start(blockerType);
  children[0].emit("error", new Error("spawn ENOENT"));
  assert.equal(blocker.isStarted(failed), false);
  assert.equal(children[0].stdin.destroyed, true);
  assert.equal(blocker.isStarted(active), true);
  assert.match(logs[0], /systemd-inhibit.*spawn ENOENT/);
  blocker.stop(active);
});

test("a synchronous launch failure leaves no active Linux hold", () => {
  const logs = [];
  const blocker = createKeepAwakeBlocker({
    platform: "linux",
    exists: () => true,
    launch() { throw new Error("launch failed"); },
    log: (message) => logs.push(message),
  });
  const failed = blocker.start(blockerType);
  assert.equal(blocker.isStarted(failed), false);
  blocker.stop(failed);
  assert.match(logs[0], /systemd-inhibit.*launch failed/);
});

test("companion retries a Linux hold after systemd-inhibit exits unexpectedly", () => {
  const { blocker, children, logs } = linuxFixture();
  const sync = createCompanionKeepAwake(blocker);
  sync(false, true);
  sync(true, false);
  assert.equal(children.length, 0);
  sync(true, true);
  sync(true, true);
  assert.equal(children.length, 1);
  children[0].emit("spawn");
  children[0].emit("exit", 1, null);
  assert.match(logs[0], /systemd-inhibit.*exit code 1/);
  sync(true, true);
  assert.equal(children.length, 2);
  sync(false, true);
  assert.equal(children[1].stdin.writableEnded, true);
});

test("Linux without systemd-inhibit falls back to Electron's blocker", () => {
  const logs = [];
  const electronBlocker = { start: () => 7, isStarted: () => true, stop: () => {} };
  const blocker = createKeepAwakeBlocker({
    platform: "linux", electronBlocker, exists: () => false,
    launch: () => assert.fail("launched a missing systemd-inhibit"), log: (message) => logs.push(message),
  });
  assert.equal(blocker, electronBlocker);
  assert.match(logs[0], /systemd-inhibit not found/);
});

for (const platform of ["darwin", "win32"]) {
  test(`${platform} keeps Electron's blocker type and ID`, () => {
    const calls = [];
    const electronBlocker = {
      start(type) { calls.push(["start", type]); return 42; },
      isStarted(id) { calls.push(["isStarted", id]); return true; },
      stop(id) { calls.push(["stop", id]); },
    };
    const blocker = createKeepAwakeBlocker({
      platform, electronBlocker, launch: () => assert.fail(`${platform} launched systemd-inhibit`),
    });
    assert.equal(blocker, electronBlocker);
    const id = blocker.start(blockerType);
    assert.equal(blocker.isStarted(id), true);
    blocker.stop(id);
    assert.deepEqual(calls, [["start", blockerType], ["isStarted", 42], ["stop", 42]]);
  });
}
