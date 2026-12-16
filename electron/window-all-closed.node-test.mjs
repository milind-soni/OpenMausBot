import assert from "node:assert/strict";
import test from "node:test";

import { createAllWindowsClosedQuit } from "./window-all-closed.mjs";

function harness({ platform = "linux", windows = [], stayOpen, reopen } = {}) {
  const listeners = new Map();
  const app = {
    on: (event, fn) => listeners.set(event, fn),
    quit: () => app.quitCalls.push(1),
    quitCalls: [],
  };
  const quit = createAllWindowsClosedQuit({ app, platform, allWindows: () => windows, ...(stayOpen ? { stayOpen } : {}), ...(reopen ? { reopen } : {}) });
  return { app, quit, windows, emit: (event) => listeners.get(event)?.() };
}

test("an empty window set during startup does not quit", () => {
  const { app, emit } = harness();
  emit("window-all-closed");
  assert.equal(app.quitCalls.length, 0);
});

test("a drain that fired during startup still quits once startup settles", () => {
  const { app, quit, emit } = harness();
  // The splash fallback destroyed the only window mid-boot: the gated event will not fire again.
  emit("window-all-closed");
  quit.settleStartup();
  assert.equal(app.quitCalls.length, 1);
});

test("startup that settles with a live window stays up, then quits on the last close", () => {
  const windows = [{}];
  const { app, quit, emit } = harness({ windows });
  quit.settleStartup();
  assert.equal(app.quitCalls.length, 0);
  windows.length = 0;
  emit("window-all-closed");
  assert.equal(app.quitCalls.length, 1);
});

test("macOS never quits on the window drain, before or after startup", () => {
  const { app, quit, emit } = harness({ platform: "darwin" });
  emit("window-all-closed");
  quit.settleStartup();
  emit("window-all-closed");
  assert.equal(app.quitCalls.length, 0);
});

test("a boot drained mid-startup recovers into the main window instead of exiting (#2028)", () => {
  const windows = [];
  const { app, quit, emit } = harness({ windows });
  // The splash fallback destroyed the only window; boot is still running.
  emit("window-all-closed");
  assert.equal(app.quitCalls.length, 0);
  windows.push({});
  quit.settleStartup();
  assert.equal(app.quitCalls.length, 0);
  windows.length = 0;
  emit("window-all-closed");
  assert.equal(app.quitCalls.length, 1);
});

test("kept open with no window while something needed it: once that ends, the app quits as it would have", () => {
  let restoring = true;
  const { app, quit, emit } = harness({ stayOpen: () => restoring });
  quit.settleStartup();
  emit("window-all-closed");
  assert.equal(app.quitCalls.length, 0, "kept open while it is needed");
  restoring = false;
  quit.check();
  assert.equal(app.quitCalls.length, 1, "never left running out of sight");
});

test("during startup, with no window, a reopen brings one back; with none, startup still waits as before", () => {
  const reopened = [];
  const windows = [];
  const { app, emit } = harness({ windows, reopen: () => { reopened.push(1); windows.push({}); return true; } });
  emit("window-all-closed");
  assert.deepEqual(reopened, [1]);
  assert.equal(app.quitCalls.length, 0);
  const plain = harness();
  plain.emit("window-all-closed");
  assert.equal(plain.app.quitCalls.length, 0);
});

test("macOS keeps its dock behaviour: a check never quits it", () => {
  const { app, quit } = harness({ platform: "darwin" });
  quit.settleStartup();
  quit.check();
  assert.equal(app.quitCalls.length, 0);
});
