import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import Module, { createRequire } from "node:module";
import { basename } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import test from "node:test";

import { createUpdaterCoordinator } from "./updater-coordinator.mjs";

function fixture(t, admin = false) {
  const events = [];
  const launches = [];
  const states = [];
  const electron = { autoUpdater: new EventEmitter(), shell: { openPath: async () => "Windows blocked the file" } };
  electron.autoUpdater.on("before-quit-for-update", () => events.push("release"));
  const load = Module._load;
  t.mock.method(Module, "_load", function (name, ...args) {
    return name === "electron" ? electron : load.call(this, name, ...args);
  });
  const resources = process.resourcesPath;
  process.resourcesPath = "/fixture";
  t.after(() => {
    if (resources === undefined) delete process.resourcesPath;
    else process.resourcesPath = resources;
  });
  const { NsisUpdater } = createRequire(import.meta.url)("./vendor/electron-updater.cjs");
  const updater = Object.create(NsisUpdater.prototype);
  EventEmitter.call(updater);
  updater._logger = { info() {}, warn() {}, error() {} };
  updater.app = { quit: () => events.push("quit") };
  updater.downloadedUpdateHelper = { file: "setup.exe", downloadedFileInfo: { isAdminRightsRequired: admin } };
  updater.spawnLog = (file, args) => new Promise((resolve, reject) => {
    launches.push({ file: basename(file), args, succeed: () => resolve(true),
      fail: (code) => reject(Object.assign(new Error(code), { code })) });
  });
  const coordinator = createUpdaterCoordinator(updater, (state) => states.push(state));
  return { coordinator, events, launches, states, updater, electron };
}

for (const code of ["EPERM", "EACCES", "UNKNOWN", "ENOENT"]) {
  test(`Windows update: ${code} launch failure keeps the app open and permits another launch`, async (t) => {
    const { coordinator, events, launches, states } = fixture(t);
    coordinator.install();
    coordinator.install();
    await tick();
    assert.deepEqual(events, []);
    assert.equal(launches.length, 1);
    assert.deepEqual(launches[0].args, ["--updated", "/S", "--force-run"]);
    launches[0].fail(code);
    await tick();
    if (code === "EACCES" || code === "UNKNOWN") {
      assert.equal(launches[1].file, "elevate.exe");
      assert.deepEqual(events, []);
      assert.equal(states.at(-1).status, "installing");
      launches[1].fail("EPERM");
      await tick();
    }
    assert.equal(states.at(-1).status, "error");
    assert.ok(states.at(-1).message);
    assert.deepEqual(events, []);
    const attempts = launches.length;
    coordinator.install();
    assert.equal(launches.length, attempts + 1);
    launches.at(-1).succeed();
    await tick();
    await tick();
    assert.deepEqual(events, ["release", "quit"]);
  });
}

test("Windows update: required elevation waits for the helper to start", async (t) => {
  const { coordinator, launches, events } = fixture(t, true);
  coordinator.install();
  await tick();
  assert.equal(launches[0].file, "elevate.exe");
  assert.deepEqual(events, []);
  launches[0].succeed();
  await tick();
  await tick();
  assert.deepEqual(events, ["release", "quit"]);
});

for (const code of ["EACCES", "ENOENT"]) {
  test(`Windows update: successful ${code} fallback quits once`, async (t) => {
    const { coordinator, launches, events, electron, updater } = fixture(t);
    electron.shell.openPath = async () => "";
    coordinator.install();
    launches[0].fail(code);
    await tick();
    if (code === "EACCES") {
      assert.deepEqual(launches[1].args, ["setup.exe", "--updated", "/S", "--force-run"]);
      launches[1].succeed();
    }
    await tick();
    await tick();
    updater.quitAndInstall(true, true);
    assert.deepEqual(events, ["release", "quit"]);
    assert.equal(launches.length, code === "EACCES" ? 2 : 1);
  });
}

test("Windows update: an ordinary exit does not request a second quit", async (t) => {
  const { updater, launches, events } = fixture(t);
  const started = updater.install(true, false);
  assert.deepEqual(launches[0].args, ["--updated", "/S"]);
  launches[0].succeed();
  await started;
  await tick();
  assert.deepEqual(events, []);
});

test("Windows update: missing download metadata reports failure without quitting", async (t) => {
  const { coordinator, updater, states, launches, events } = fixture(t);
  updater.downloadedUpdateHelper = null;
  coordinator.install();
  await tick();
  assert.equal(states.at(-1).status, "error");
  assert.deepEqual(launches, []);
  assert.deepEqual(events, []);
});

test("Windows update: feed errors cannot release an install in flight", async (t) => {
  const { coordinator, updater, launches, states, events } = fixture(t);
  let rejectCheck;
  updater.checkForUpdates = () => new Promise((_, reject) => { rejectCheck = reject; });
  const checking = coordinator.check(true);
  coordinator.install();
  const error = new Error("feed offline");
  updater.emit("error", error);
  rejectCheck(error);
  await checking;
  assert.equal(states.at(-1).status, "installing");
  launches[0].fail("EPERM");
  await tick();
  assert.equal(states.at(-1).status, "error");
  assert.deepEqual(events, []);
});

test("Windows update: a shell launch after the restart hold expires cannot quit or launch twice", async (t) => {
  const { coordinator, launches, states, events, electron } = fixture(t);
  let finish;
  electron.shell.openPath = () => new Promise((resolve) => { finish = resolve; });
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  coordinator.install(601000);
  launches[0].fail("ENOENT");
  await tick();
  t.mock.timers.tick(600000);
  finish("");
  await tick();
  await tick();
  assert.deepEqual(events, []);
  assert.equal(states.at(-1).status, "error");
  assert.equal(states.at(-1).retryable, false);
  assert.equal(states.at(-1).messageKey, "native.update.restartDeferred");
  assert.doesNotMatch(states.at(-1).message, /quit and reopen/i);
  coordinator.install();
  assert.equal(launches.length, 1);
});

test("Windows update: a launch inside the restart hold can quit", async (t) => {
  const { coordinator, launches, events } = fixture(t);
  coordinator.install(Date.now() + 600000);
  launches[0].succeed();
  await tick();
  await tick();
  assert.deepEqual(events, ["release", "quit"]);
});

test("Windows update: a synchronous installer error still reaches the coordinator", (t) => {
  const { coordinator, updater, states, events } = fixture(t);
  updater.doInstall = () => { throw new Error("could not launch"); };
  coordinator.install();
  assert.equal(states.at(-1).status, "error");
  assert.deepEqual(events, []);
});

test("the packaged NSIS check waits for exit without closing the app, even without --updated", () => {
  const config = readFileSync(new URL("../electron-builder.yml", import.meta.url), "utf8");
  assert.match(config, /^nsis:\r?\n  include: build\/installer\.nsh$/m);
  const script = readFileSync(new URL("../build/installer.nsh", import.meta.url), "utf8");
  assert.match(script, /^!macro customCheckAppRunning$/m);
  assert.match(script, /OpenProcess\(i 0x00101000,/);
  assert.match(script, /QueryFullProcessImageNameW/);
  assert.match(script, /GetFileInformationByHandle/);
  const instructions = script.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith(";"));
  const wait = instructions.findIndex(line => line.includes("WaitForSingleObject"));
  assert.ok(wait >= 0);
  assert.match(instructions[wait], /i\.r2'$/);
  assert.match(instructions[wait + 1], /CloseHandle\(p r7\)/);
  const destination = label => {
    const index = instructions.indexOf(label + ":");
    assert.ok(index >= 0, "missing branch target " + label);
    return instructions[index + 1];
  };
  const [compare, result, success, exited, failed] = instructions[wait + 2].split(/\s+/);
  assert.deepEqual([compare, result, success], ["StrCmp", "$2", "0"]);
  assert.match(destination(exited), /CreateToolhelp32Snapshot/);
  assert.equal(destination(failed), "System::Free $0");
  assert.deepEqual(instructions.filter(line => line.includes("omb_clear")), [
    "StrCmp $5 18 omb_clear omb_close", "omb_clear:",
  ]);
  assert.match(script, /SetErrorLevel 1\s+Quit/);
  assert.doesNotMatch(script, /KILL_PROCESS|_CHECK_APP_RUNNING|TerminateProcess|taskkill|Stop-Process|WM_CLOSE|isUpdated/i);
});

test("a delayed elevated Windows installer cannot quit a reopened server", async t => {
  const { coordinator, launches, states, events } = fixture(t, true);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  coordinator.install(601000);
  t.mock.timers.tick(120000);
  assert.doesNotMatch(states.at(-1).message ?? "", /quit and reopen/i);
  t.mock.timers.tick(480000);
  launches[0].succeed();
  await tick();
  await tick();
  assert.deepEqual(events, []);
  assert.equal(states.at(-1).messageKey, "native.update.restartDeferred");
});
