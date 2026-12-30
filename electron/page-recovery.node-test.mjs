import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import environments from "./environments.cjs";
import nativeText from "./native-text.cjs";
import { HEALTHY_MS, LOAD_RETRY_MS, LOAD_WAIT_MS, PAGE_RELOADS, recoverPage, recoverWindowPage } from "./page-recovery.mjs";

const LOCAL = "http://127.0.0.1:8799", CHAT = `${LOCAL}/#chat`, OFFICE = "https://office.example", ELSEWHERE = "https://elsewhere.example/report";
const gone = (page, reason = "crashed") => page.emit("render-process-gone", {}, { reason, exitCode: 5 });

/** Node's mock timers run a timer set by another timer only on a later tick. */
const passer = (t) => (ms) => { for (let left = ms; left > 0; left -= 1_000) t.mock.timers.tick(Math.min(left, 1_000)); };

/** A page beside fake timers. `up`: each load brings a document; `loading`: the load under way has no answer yet. */
function fakePage(t, more = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  return Object.assign(new EventEmitter(), { up: true, loading: false, isLoadingMainFrame() { return this.loading; } }, more);
}

function page(t, { asks = true } = {}) {
  const contents = fakePage(t), told = { reloads: 0, again: null, stopping: false };
  recoverPage(contents, { reload: () => { told.reloads++; if (contents.up) contents.emit("did-navigate", {}, CHAT); }, gaveUp: asks ? (again) => { told.again = again; } : null, stopping: () => told.stopping });
  return { contents, told, pass: passer(t) };
}

test("a page whose process went away is loaded again, whatever took it", (t) => {
  const { contents, told, pass } = page(t);
  for (const [i, reason] of ["crashed", "killed", "oom", "abnormal-exit", "launch-failed", "integrity-failure"].entries()) {
    gone(contents, reason);
    pass(HEALTHY_MS);
    assert.equal(told.reloads, i + 1, reason);
  }
});

test("a clean exit, and any exit while the app quits, loads nothing", (t) => {
  const { contents, told } = page(t);
  gone(contents, "clean-exit");
  told.stopping = true;
  gone(contents, "killed");
  assert.deepEqual([told.reloads, told.again], [0, null]);
});

test("a page that keeps going away is given up on, even when each reload lasts a while", (t) => {
  const { contents, told, pass } = page(t);
  for (let i = 0; i < PAGE_RELOADS; i++) { gone(contents); pass(HEALTHY_MS - 1); }
  assert.deepEqual([told.reloads, told.again], [PAGE_RELOADS, null]);
  gone(contents);
  assert.equal(told.reloads, PAGE_RELOADS, "no reload of its own any more");
  told.again();
  assert.equal(told.reloads, PAGE_RELOADS + 1, "asked for, it loads at once");
  gone(contents);
  assert.equal(told.reloads, PAGE_RELOADS + 2, "and has its reloads back");
});

test("a page that stayed up long enough has its reloads back", (t) => {
  const { contents, told, pass } = page(t);
  for (let i = 0; i < PAGE_RELOADS * 3; i++) { gone(contents); pass(HEALTHY_MS); }
  assert.deepEqual([told.reloads, told.again], [PAGE_RELOADS * 3, null]);
});

test("a reload that brings no page is tried again until one comes", (t) => {
  const { contents, told, pass } = page(t);
  contents.up = false;
  gone(contents);
  pass(LOAD_RETRY_MS * 3);
  assert.equal(told.reloads, 4);
  contents.up = true;
  pass(LOAD_RETRY_MS);
  assert.equal(told.reloads, 5);
  pass(HEALTHY_MS);
  assert.deepEqual([told.reloads, told.again], [5, null], "a page that came is left alone");
});

test("a page that never comes is given up on, whether its loads fail or never answer", (t) => {
  const { contents, told, pass } = page(t);
  contents.up = false;
  gone(contents);
  pass(LOAD_WAIT_MS - 1);
  assert.equal(told.again, null);
  pass(1);
  assert.equal(typeof told.again, "function");
  const failed = told.reloads;
  pass(HEALTHY_MS);
  assert.equal(told.reloads, failed, "and not loaded again by itself");
  told.again = null;
  contents.loading = true;
  gone(contents);
  pass(LOAD_WAIT_MS);
  assert.deepEqual([told.reloads, typeof told.again], [failed + 1, "function"], "a load with no answer yet is not cut off");
});

test("nothing loads again once the app quits or the page is gone for good", (t) => {
  const { contents, told, pass } = page(t);
  contents.up = false;
  gone(contents);
  told.stopping = true;
  pass(LOAD_WAIT_MS);
  assert.deepEqual([told.reloads, told.again], [1, null]);
  told.stopping = false;
  gone(contents);
  contents.emit("destroyed");
  pass(LOAD_WAIT_MS);
  assert.deepEqual([told.reloads, told.again], [2, null]);
});

test("a page with nobody to ask gets one reload every HEALTHY_MS, and stays once it holds", (t) => {
  const { contents, told, pass } = page(t, { asks: false });
  for (let i = 0; i <= PAGE_RELOADS; i++) gone(contents);
  assert.equal(told.reloads, PAGE_RELOADS);
  for (let i = 1; i <= 5; i++) {
    pass(HEALTHY_MS - 1);
    assert.equal(told.reloads, PAGE_RELOADS + i - 1);
    pass(1);
    assert.equal(told.reloads, PAGE_RELOADS + i);
    if (i < 5) gone(contents);
  }
  pass(HEALTHY_MS * 3);
  assert.equal(told.reloads, PAGE_RELOADS + 5);
});

function appWindow(t, { visible = true, url = CHAT } = {}) {
  const places = { environments: [{ id: "office", kind: "remote", name: "Office", origin: OFFICE }], activeId: "local" };
  const allowed = (to) => environments.workspaceNavigationAllowed(to, places, LOCAL);
  const contents = fakePage(t, { loaded: [], url, getURL() { return this.url; },
    navigate(to) { this.emit("did-start-navigation", {}, to, false, true); if (this.up) { this.url = to; this.emit("did-navigate", {}, to); } },
    // A page's own navigation: Electron tells of its start, then the guard may refuse it.
    follow(to) { if (allowed(to)) this.navigate(to); else this.emit("did-start-navigation", {}, to, false, true); },
    async loadURL(to) { this.loaded.push(to); this.navigate(to); if (!this.up) throw new Error("ERR_FAILED"); } });
  const win = Object.assign(new EventEmitter(), { visible, destroyed: false, isDestroyed() { return this.destroyed; }, isVisible() { return this.visible; } });
  const asked = [], records = [], state = { quits: 0 };
  recoverWindowPage(win, contents, { allowed, home: () => environments.activeEnvironment(places)?.origin ?? LOCAL, t: nativeText.englishText.t, quit: () => { state.quits++; }, stopping: () => false, record: (event) => records.push(event),
    dialog: { showMessageBox: (parent, options) => new Promise((resolve) => asked.push({ parent, options, answer: async (response) => { resolve({ response }); await new Promise(setImmediate); } })) } });
  if (url) contents.navigate(url);
  const crashLoop = () => { for (let i = 0; i <= PAGE_RELOADS; i++) gone(contents); };
  return { win, contents, places, asked, records, state, crashLoop, pass: passer(t) };
}

test("the window's page crashing on every load ends in a native question on the window: Reload, or Quit", async (t) => {
  const w = appWindow(t);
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

test("one question at a time: a page that is given up on again while it is open adds none", async (t) => {
  const w = appWindow(t);
  w.crashLoop();
  w.crashLoop();
  assert.deepEqual([w.asked.length, w.records.filter((event) => !event.attempt).length], [1, 1]);
  await w.asked[0].answer(0);
  w.crashLoop();
  assert.equal(w.asked.length, 2, "answered, it may ask again");
});

test("Quit quits without another reload, and a window closed meanwhile is left alone", async (t) => {
  const quitting = appWindow(t);
  quitting.crashLoop();
  await quitting.asked[0].answer(1);
  assert.deepEqual([quitting.contents.loaded.length, quitting.state.quits], [PAGE_RELOADS, 1]);
  t.mock.timers.reset();
  const closed = appWindow(t);
  closed.crashLoop();
  closed.win.destroyed = true;
  await closed.asked[0].answer(0);
  assert.equal(closed.contents.loaded.length, PAGE_RELOADS);
});

test("a page whose server is down comes back when the server does, or ends in the question", (t) => {
  const w = appWindow(t);
  w.contents.up = false;
  gone(w.contents);
  w.pass(LOAD_RETRY_MS);
  w.contents.up = true;
  w.pass(LOAD_WAIT_MS);
  assert.deepEqual(w.contents.loaded, [CHAT, CHAT, CHAT]);
  assert.deepEqual([w.asked.length, w.records], [0, [{ kind: "recovery", attempt: 1 }]]);
  w.contents.up = false;
  gone(w.contents);
  w.pass(LOAD_WAIT_MS);
  assert.equal(w.asked.length, 1);
});

test("a crash before the first page arrived starts that load again", (t) => {
  const w = appWindow(t, { url: "" });
  w.contents.up = false;
  w.contents.navigate(CHAT);
  gone(w.contents, "launch-failed");
  assert.deepEqual(w.contents.loaded, [CHAT]);
});

test("an error page or a blank one is never what loads again: the page the window had is", (t) => {
  const w = appWindow(t);
  for (const url of ["chrome-error://chromewebdata/", "about:blank", ""]) {
    w.contents.url = url;
    gone(w.contents);
    assert.equal(w.contents.loaded.at(-1), CHAT, url);
  }
});

test("a crash during a switch to another place goes on to that place; otherwise the page returns where the person was", (t) => {
  const w = appWindow(t);
  w.places.activeId = "office";
  w.contents.up = false;
  w.contents.navigate(`${OFFICE}/chat/7`);
  w.contents.up = true;
  gone(w.contents);
  assert.equal(w.contents.loaded.at(-1), `${OFFICE}/chat/7`);
  w.contents.url = `${OFFICE}/chat/8`;
  gone(w.contents);
  assert.equal(w.contents.loaded.at(-1), `${OFFICE}/chat/8`);
  w.places.activeId = "local";
  gone(w.contents);
  assert.equal(w.contents.loaded.at(-1), LOCAL, "this computer is open, and its page had not started to load");
});

test("an address the navigation guard refused is never what loads after a crash", (t) => {
  for (const link of [ELSEWHERE, `${OFFICE}/`, "data:text/html,report", "openmausbot://pair"]) {
    const w = appWindow(t);
    w.contents.follow(link);
    gone(w.contents);
    w.contents.follow(link);
    w.contents.url = "";
    gone(w.contents);
    w.contents.follow(link);
    w.contents.follow(`${LOCAL}/?desktop-settings=workspaces`);
    gone(w.contents);
    assert.deepEqual(w.contents.loaded, [CHAT, CHAT, `${LOCAL}/?desktop-settings=workspaces`], link);
    t.mock.timers.reset();
  }
  const first = appWindow(t, { url: "" });
  first.contents.follow(ELSEWHERE);
  gone(first.contents);
  assert.deepEqual(first.contents.loaded, [LOCAL], "with no page before it, the open place's start loads");
});

test("the app's own note that its server is down comes back, and a link on it that was refused does not", (t) => {
  const note = "data:text/html,down", w = appWindow(t, { url: note });
  w.contents.follow(ELSEWHERE);
  gone(w.contents);
  assert.deepEqual(w.contents.loaded, [note]);
});

test("a window that is hidden or minimised asks once it is back, however it comes back", (t) => {
  for (const back of ["show", "restore", "focus"]) {
    const w = appWindow(t, { visible: false });
    w.crashLoop();
    w.crashLoop();
    w.win.emit("focus");
    assert.equal(w.asked.length, 0);
    w.win.visible = true;
    for (const event of [back, "show", "restore", "focus"]) w.win.emit(event);
    assert.equal(w.asked.length, 1, back);
    t.mock.timers.reset();
  }
  const opened = appWindow(t, { visible: false });
  opened.crashLoop();
  opened.contents.navigate(CHAT);
  opened.win.visible = true;
  opened.win.emit("show");
  assert.equal(opened.asked.length, 0, "a page opened there meanwhile needs no question");
});
