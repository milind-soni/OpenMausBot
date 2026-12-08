import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { BUSY_WAITS_MS, cleanWorkspaceDir, createCleanWorkspace, HOLD_WAIT_MS, profileDir, profilesDir } from "./clean-workspace.mjs";

// Why a workspace of this computer's own didn't open (clean-workspace.mjs `open`, `enter`): every answer of false leaves
// one line in the log, and what ends by itself within seconds (another switch under way, the own copy held) is waited for.
const CLOUD = "https://omb-t-1.fly.dev";

/** A frozen computer with the real swap's answers scripted: `answers` are given in turn, then `{ ok: true }`. */
function computer(t) {
  const parent = mkdtempSync(join(tmpdir(), "omb-clean-open-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const dataDir = join(parent, ".openmausbot");
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "moved.json"), JSON.stringify({ v: 1, at: 1, cloud: CLOUD }));
  const w = { dataDir, running: dataDir, swaps: [], answers: [], logs: [], slept: [], allowed: true, limit: null, turn: 1, onSleep: null };
  w.clean = createCleanWorkspace({
    turn: () => w.turn, dataDir: () => dataDir, running: () => w.running, allowed: () => w.allowed, log: (line) => w.logs.push(line),
    swap: async (dir) => { w.swaps.push(dir); const said = w.answers.shift() ?? { ok: true }; if (said instanceof Error) throw said; if (said.ok) w.running = dir; return said; },
    // The waits never pass by themselves: a test ends the one for a hold (`w.limit()`), and the ones between swaps are instant.
    sleep: (ms) => { w.slept.push(ms); w.onSleep?.(); return ms === HOLD_WAIT_MS ? new Promise((resolve) => { w.limit = resolve; }) : Promise.resolve(); },
  });
  return w;
}
const turn = () => new Promise((resolve) => setImmediate(resolve));

test("a profiles folder that can't be made (a file sits where it goes): the profile doesn't open, nothing is swapped, and the log says why", async (t) => {
  const w = computer(t);
  writeFileSync(profilesDir(w.dataDir), "not a folder");
  assert.equal(await w.clean.open("default"), false);
  assert.deepEqual(w.swaps, [], "the server that runs is never stopped for a folder that can't be set up");
  assert.equal(w.running, w.dataDir);
  assert.equal(w.logs.length, 1);
  assert.match(w.logs[0], /^profile default: could not set it up \(/);
});

test("the same for the clean workspace's folder", async (t) => {
  const w = computer(t);
  writeFileSync(cleanWorkspaceDir(w.dataDir), "not a folder");
  assert.equal(await w.clean.enter(), false);
  assert.deepEqual(w.swaps, []);
  assert.match(w.logs.join("\n"), /^clean workspace: could not set it up \(/);
});

test("a swap refused because another switch is under way is asked again, a few times, and then opens", async (t) => {
  const w = computer(t);
  w.answers = [{ ok: false, error: "busy" }, { ok: false, error: "busy" }];
  assert.equal(await w.clean.open("default"), true);
  assert.equal(w.swaps.length, 3);
  assert.deepEqual(w.slept, BUSY_WAITS_MS.slice(0, 2));
  assert.equal(w.running, profileDir(w.dataDir, "default"));
  assert.deepEqual(w.logs, [], "nothing failed");
});

test("the clean workspace and the way back wait for that switch too", async (t) => {
  const w = computer(t);
  w.answers = [{ ok: false, error: "busy" }];
  assert.equal(await w.clean.enter(), true);
  w.answers = [{ ok: false, error: "busy" }];
  assert.equal(await w.clean.leave(), true);
  assert.equal(w.running, w.dataDir);
  assert.deepEqual(w.slept, [BUSY_WAITS_MS[0], BUSY_WAITS_MS[0]]);
});

test("a switch that never ends is not waited for for ever: after the last wait it didn't open, and the log says busy", async (t) => {
  const w = computer(t);
  w.answers = Array.from({ length: 10 }, () => ({ ok: false, error: "busy" }));
  assert.equal(await w.clean.open("default"), false);
  assert.equal(w.swaps.length, BUSY_WAITS_MS.length + 1);
  assert.deepEqual(w.slept, [...BUSY_WAITS_MS]);
  assert.equal(w.clean.ownCopy(), true, "and the copy's own server answers the move again");
  assert.deepEqual(w.logs, [`clean workspace: could not start on ${profileDir(w.dataDir, "default")} (busy)`]);
});

test("any other failure is not asked again: the server was stopped and started once, and the log has the reason", async (t) => {
  const w = computer(t);
  w.answers = [{ ok: false, error: "switch-failed" }, new Error("no server child")];
  assert.equal(await w.clean.open("default"), false);
  assert.equal(await w.clean.open("default"), false);
  assert.equal(w.swaps.length, 2);
  assert.deepEqual(w.slept, []);
  assert.deepEqual(w.logs.map((line) => line.replace(/^.*\(/, "(")), ["(switch-failed)", "(no server child)"]);
});

test("every refusal says why: an app that can't sign in here, a name that is no profile's, a background start with no folder, the own copy held", async (t) => {
  const w = computer(t);
  assert.equal(await w.clean.open("../outside"), false);
  assert.equal(await w.clean.open("work", { background: true }), false);
  w.allowed = false;
  assert.equal(await w.clean.open("default"), false);
  assert.equal(await w.clean.enter(), false);
  w.allowed = true;
  await w.clean.holding(async () => {
    assert.equal(await w.clean.open("default"), false);
    assert.equal(await w.clean.enter(), false);
  });
  assert.deepEqual(w.swaps, []);
  assert.equal(existsSync(profilesDir(w.dataDir)), false, "and nothing was made on disk");
  assert.equal(w.logs.length, 6);
  for (const [line, why] of [[0, /not a profile's name/], [1, /profile work: not started in the background \(it has no folder yet\)/], [2, /profile default: not opened \(this app can't sign in here\)/],
    [3, /clean workspace: not opened \(this app can't sign in here\)/], [4, /profile default: not opened \(this computer's own copy is held/], [5, /clean workspace: not opened \(this computer's own copy is held/]]) assert.match(w.logs[line], why);
});

test("unheld() settles when what holds the own copy is done, however many hold it, and at once when nothing does", async (t) => {
  const w = computer(t);
  assert.equal(await w.clean.unheld(), true);
  assert.deepEqual(w.slept, [], "nothing to wait for");
  let first, second;
  const one = w.clean.holding(() => new Promise((resolve) => { first = resolve; }));
  const two = w.clean.holding(() => new Promise((resolve) => { second = resolve; }));
  await turn();
  let freed = null;
  const waiting = w.clean.unheld().then((value) => { freed = value; });
  first(); await one; await turn();
  assert.equal(freed, null, "one still holds it");
  second(); await two; await waiting;
  assert.equal(freed, true);
  w.limit();
  assert.equal(await w.clean.unheld(), true, "the wait's own limit, passing later, changes nothing");
});

test("unheld() gives up at its limit while the copy is still held, and a failed hold frees it like any other", async (t) => {
  const w = computer(t);
  let done;
  const hold = w.clean.holding(() => new Promise((resolve) => { done = resolve; }));
  await turn();
  const waiting = w.clean.unheld();
  await turn();
  assert.deepEqual(w.slept, [HOLD_WAIT_MS]);
  w.limit();
  assert.equal(await waiting, false);
  done(); await hold;
  const failing = w.clean.holding(async () => { await turn(); throw new Error("the lift failed"); });
  const next = w.clean.unheld();
  await assert.rejects(failing, /the lift failed/);
  assert.equal(await next, true);
});

// main's swap reads the rail's count of places asked for each time it is called, and moves the window while that count is
// still the one it read: asked again after the person chose another place, it would open the profile over their choice.
test("busy, and the person picks another place while it waits: the swap is not asked again, so nothing opens over the place they chose", async (t) => {
  const w = computer(t);
  w.answers = [{ ok: false, error: "busy" }];
  w.onSleep = () => { w.turn++; };
  assert.equal(await w.clean.open("default"), false);
  assert.equal(w.swaps.length, 1, "asked once, never again");
  assert.equal(w.running, w.dataDir);
  assert.deepEqual(w.logs, [`clean workspace: could not start on ${profileDir(w.dataDir, "default")} (busy, and another place was asked for meanwhile)`]);
});

test("a start in the background is nobody's click: it is asked again whatever the person picks meanwhile", async (t) => {
  const w = computer(t);
  mkdirSync(profileDir(w.dataDir, "default"), { recursive: true });
  w.answers = [{ ok: false, error: "busy" }];
  w.onSleep = () => { w.turn++; };
  assert.equal(await w.clean.open("default", { background: true }), true);
  assert.equal(w.swaps.length, 2);
});
