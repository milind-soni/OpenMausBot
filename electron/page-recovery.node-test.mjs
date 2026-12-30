import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import nativeText from "./native-text.cjs";
import { HEALTHY_MS, PAGE_RELOADS, recoverPage, recoverWindowPage } from "./page-recovery.mjs";

const gone = (page, reason = "crashed") => page.emit("render-process-gone", {}, { reason, exitCode: 5 });

function page() {
  const contents = new EventEmitter(), told = { reloads: 0, again: null, stopping: false, at: 1_000_000 };
  recoverPage(contents, { reload: () => { told.reloads++; }, gaveUp: (again) => { told.again = again; }, stopping: () => told.stopping, now: () => told.at });
  return { contents, told };
}

test("a page whose process went away is loaded again, whatever took it", () => {
  for (const reason of ["crashed", "killed", "oom", "abnormal-exit", "launch-failed", "integrity-failure"]) {
    const { contents, told } = page();
    gone(contents, reason);
    assert.equal(told.reloads, 1, reason);
  }
});

test("a clean exit, and any exit while the app quits, loads nothing", () => {
  const { contents, told } = page();
  gone(contents, "clean-exit");
  told.stopping = true;
  gone(contents, "killed");
  assert.deepEqual([told.reloads, told.again], [0, null]);
});

test("a page that keeps going away is given up on, even when each reload lasts a while", () => {
  const { contents, told } = page();
  for (let i = 0; i < PAGE_RELOADS; i++) { gone(contents); told.at += HEALTHY_MS - 1; }
  assert.deepEqual([told.reloads, told.again], [PAGE_RELOADS, null]);
  gone(contents);
  assert.equal(told.reloads, PAGE_RELOADS, "no reload of its own any more");
  told.again();
  assert.equal(told.reloads, PAGE_RELOADS + 1, "asked for, it loads at once");
  gone(contents);
  assert.equal(told.reloads, PAGE_RELOADS + 2, "and has its reloads back");
});

test("a page that stayed up long enough has its reloads back", () => {
  const { contents, told } = page();
  for (let i = 0; i < PAGE_RELOADS * 3; i++) { gone(contents); told.at += HEALTHY_MS; }
  assert.deepEqual([told.reloads, told.again], [PAGE_RELOADS * 3, null]);
});

const CHAT = "http://127.0.0.1:8799/#chat";

function appWindow({ visible = true, url = CHAT } = {}) {
  const contents = Object.assign(new EventEmitter(), { loaded: [], crashed: true, isCrashed() { return this.crashed; }, getURL: () => url, reload() { this.loaded.push("reload"); }, async loadURL(to) { this.loaded.push(to); throw new Error("ERR_FAILED"); } });
  const win = Object.assign(new EventEmitter(), { destroyed: false, isDestroyed() { return this.destroyed; }, isVisible: () => visible });
  const asked = [], records = [], state = { quits: 0 };
  recoverWindowPage(win, contents, { t: nativeText.englishText.t, quit: () => { state.quits++; }, stopping: () => false, record: (event) => records.push(event),
    dialog: { showMessageBox: (parent, options) => new Promise((resolve) => asked.push({ parent, options, answer: async (response) => { resolve({ response }); await new Promise(setImmediate); } })) } });
  const crashLoop = () => { for (let i = 0; i <= PAGE_RELOADS; i++) gone(contents); };
  return { win, contents, asked, records, state, crashLoop };
}

test("the window's page crashing on every load ends in a native question on the window: Reload, or Quit", async () => {
  const w = appWindow();
  w.crashLoop();
  assert.deepEqual(w.contents.loaded, Array(PAGE_RELOADS).fill(CHAT));
  assert.equal(w.asked.length, 1);
  const [{ parent, options, answer }] = w.asked;
  assert.equal(parent, w.win);
  assert.deepEqual([options.buttons, options.defaultId, options.cancelId], [["Reload", "Quit"], 0, 0]);
  assert.deepEqual(w.records, [{ kind: "recovery", attempt: 1 }, { kind: "recovery", attempt: 2 }, { kind: "recovery", attempt: 3 }, { kind: "recovery" }]);
  await answer(0);
  assert.deepEqual([w.contents.loaded.length, w.state.quits], [PAGE_RELOADS + 1, 0]);
});

test("Quit quits without another reload, and a window closed meanwhile is left alone", async () => {
  const quitting = appWindow();
  quitting.crashLoop();
  await quitting.asked[0].answer(1);
  assert.deepEqual([quitting.contents.loaded.length, quitting.state.quits], [PAGE_RELOADS, 1]);
  const closed = appWindow();
  closed.crashLoop();
  closed.win.destroyed = true;
  await closed.asked[0].answer(0);
  assert.equal(closed.contents.loaded.length, PAGE_RELOADS);
});

test("a crash before the first page arrived starts that load again", () => {
  const w = appWindow({ url: "" });
  gone(w.contents, "launch-failed");
  assert.deepEqual(w.contents.loaded, ["reload"]);
});

test("a hidden window asks only once the person opens it", () => {
  const w = appWindow({ visible: false });
  w.crashLoop();
  assert.equal(w.asked.length, 0);
  w.win.emit("show");
  assert.equal(w.asked.length, 1);
  const opened = appWindow({ visible: false });
  opened.crashLoop();
  opened.contents.crashed = false;
  opened.win.emit("show");
  assert.equal(opened.asked.length, 0, "a page opened there meanwhile needs no question");
});
