import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createPointAndAsk, pointerSupported } from "./point-main.mjs";
import { createPointerHelper } from "./point-helper.mjs";
import { cardBounds, displayFor, POINT_CARD } from "./point-panels.mjs";
import { parsePointerLine, pointedLabel, pointerCommand } from "./point-protocol.mjs";
import { isTalkPanel } from "./talk-panel.mjs";

const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve)); };
const line = value => JSON.stringify(value);
const MAIN = { bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 875 } };
const LEFT = { bounds: { x: -1920, y: -180, width: 1920, height: 1080 }, workArea: { x: -1920, y: -180, width: 1920, height: 1080 } };

test("the helper's lines become events; anything else is dropped", () => {
  assert.deepEqual(parsePointerLine(line({ type: "ready", protocol: 1, accessibility: true, screenRecording: false })), { type: "ready", accessibility: true, screenRecording: false });
  assert.equal(parsePointerLine(line({ type: "ready", protocol: 2, accessibility: true })), null);
  assert.deepEqual(parsePointerLine(line({ type: "triple-tap" })), { type: "triple-tap" });
  assert.deepEqual(parsePointerLine(line({ type: "cancel", reason: "key" })), { type: "cancel", reason: "key" });
  assert.equal(parsePointerLine(line({ type: "cancel", reason: "bored" })), null);
  assert.deepEqual(parsePointerLine(line({ type: "needs-access", point: { x: 3, y: 4 } })), { type: "needs-access", point: { x: 3, y: 4 } });
  const point = parsePointerLine(line({
    type: "point", point: { x: 10, y: 20 }, rect: { x: 5, y: 6, width: 70, height: 24 }, source: "accessibility",
    app: { name: "Notes", bundleId: "com.apple.Notes", pid: 7 }, windowTitle: "x".repeat(500),
    element: { role: "AXButton", title: "Save", rect: { x: 5, y: 6, width: 70, height: 24 }, value: 3 },
  }));
  assert.deepEqual(point.app, { name: "Notes", bundleId: "com.apple.Notes", pid: 7 });
  assert.deepEqual(point.element, { rect: { x: 5, y: 6, width: 70, height: 24 }, role: "AXButton", title: "Save" });
  assert.equal(point.windowTitle.length, 200);
  assert.equal(pointedLabel(point), "Save");
  for (const bad of ["", "nope", "[]", line({ type: "point", point: { x: 1, y: 1 }, rect: { x: 0, y: 0, width: -1, height: 2 }, source: "accessibility" }),
    line({ type: "point", point: { x: 1, y: 1 }, rect: { x: 0, y: 0, width: 1, height: 2 }, source: "guess" }), line({ type: "click" }), "x".repeat(70_000)]) {
    assert.equal(parsePointerLine(bad), null, bad.slice(0, 40));
  }
  assert.equal(pointerCommand("clear"), '{"type":"clear"}\n');
  assert.deepEqual(JSON.parse(pointerCommand("strings", { type: "quit", allow: "Allow" })), { type: "strings", allow: "Allow" });
  assert.equal(pointedLabel({ element: { description: `  ${"word ".repeat(20)}` } }).length, 40);
  assert.equal(pointedLabel({}), "");
  assert.equal(pointedLabel({ element: { value: "\u001bhi\u000b\u000b there" } }), "hi there");
  assert.equal(pointedLabel({ element: { role: "AXTextField", value: "what I typed" } }), "");
  assert.equal(pointedLabel({ element: { role: "AXTextArea", title: "Notes", value: "what I typed" } }), "Notes");
  assert.equal(pointedLabel({ element: { role: "AXTextField", subrole: "AXSearchField", value: "query" } }), "");
  const secret = parsePointerLine(line({ type: "point", point: { x: 1, y: 1 }, rect: { x: 0, y: 0, width: 9, height: 9 }, source: "accessibility",
    element: { role: "AXTextField", subrole: "AXSecureTextField", value: "hunter2", rect: { x: 0, y: 0, width: 9, height: 9 } } }));
  assert.equal(secret.element.value, undefined);
  assert.equal(pointerCommand("cancel"), '{"type":"cancel"}\n');
});

test("the input opens beside the pointed rect: right, else left, else below, else above, inside the work area", () => {
  const card = (rect, displays = [MAIN]) => cardBounds(rect, displays);
  assert.deepEqual(card({ x: 100, y: 200, width: 80, height: 24 }), { side: "right", bounds: { x: 192, y: 200, width: POINT_CARD.width, height: POINT_CARD.height } });
  assert.deepEqual(card({ x: 1300, y: 10, width: 100, height: 24 }), { side: "left", bounds: { x: 928, y: 33, width: POINT_CARD.width, height: POINT_CARD.height } });
  assert.deepEqual(card({ x: 20, y: 300, width: 1400, height: 200 }), { side: "below", bounds: { x: 20, y: 512, width: POINT_CARD.width, height: POINT_CARD.height } });
  assert.deepEqual(card({ x: 20, y: 400, width: 1400, height: 480 }), { side: "above", bounds: { x: 20, y: 260, width: POINT_CARD.width, height: POINT_CARD.height } });
  assert.deepEqual(card({ x: 0, y: 25, width: 1440, height: 875 }), { side: "over", bounds: { x: 1072, y: 764, width: POINT_CARD.width, height: POINT_CARD.height } });
});

test("the input stays on the display of what was pointed at", () => {
  assert.equal(displayFor({ x: -500, y: 100, width: 40, height: 20 }, [MAIN, LEFT]), LEFT);
  assert.equal(displayFor({ x: -10, y: 100, width: 40, height: 20 }, [MAIN, LEFT]), MAIN);
  assert.equal(displayFor({ x: 5000, y: 100, width: 40, height: 20 }, [LEFT, MAIN]), MAIN);
  const { side, bounds } = cardBounds({ x: -300, y: 500, width: 200, height: 30 }, [MAIN, LEFT]);
  assert.equal(side, "left");
  assert.ok(bounds.x >= -1920 && bounds.x + bounds.width <= -8, JSON.stringify(bounds));
  const edge = cardBounds({ x: -60, y: -170, width: 50, height: 20 }, [MAIN, LEFT]);
  assert.equal(edge.side, "left");
  assert.ok(edge.bounds.x + edge.bounds.width <= -8 && edge.bounds.y >= -172, JSON.stringify(edge.bounds));
});

function fakeSpawn() {
  const spawned = [];
  const spawn = (path, args, options) => {
    const proc = new EventEmitter();
    proc.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
    proc.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
    proc.written = [];
    proc.ended = false;
    proc.stdin = Object.assign(new EventEmitter(), { write: text => { proc.written.push(text); return true; }, end: () => { proc.ended = true; setImmediate(() => proc.emit("close", 0, null)); } });
    proc.kill = () => proc.emit("close", null, "SIGTERM");
    proc.say = value => proc.stdout.emit("data", `${JSON.stringify(value)}\n`);
    spawned.push({ path, args, options, proc });
    return proc;
  };
  return { spawn, spawned };
}

function fakeTimers() {
  const timers = [];
  return {
    timers,
    setTimer: (run, ms) => { const timer = { run, ms }; timers.push(timer); return timer; },
    clearTimer: timer => { const at = timers.indexOf(timer); if (at >= 0) timers.splice(at, 1); },
    fire: () => { const timer = timers.shift(); timer?.run(); return timer; },
  };
}

test("the helper process: started directly with the owner's pid, its lines read, started again after a crash, stopped by closing stdin", async () => {
  const { spawn, spawned } = fakeSpawn();
  const clock = fakeTimers();
  const events = [];
  let started = 0;
  const helper = createPointerHelper({ spawn, binary: () => "/app/pointer-helper", ownerPid: 42, onEvent: event => events.push(event), onStart: () => { started += 1; },
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: () => 0 });
  helper.start();
  await settle();
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].args, ["--owner-pid", "42"]);
  assert.deepEqual(spawned[0].options.stdio, ["pipe", "pipe", "pipe"]);
  assert.equal(started, 1);
  const first = spawned[0].proc;
  first.stdout.emit("data", '{"type":"triple-tap"}\n{"type":"esc');
  first.stdout.emit("data", 'ape"}\nnot json\n');
  assert.deepEqual(events, [{ type: "triple-tap" }, { type: "escape" }]);
  assert.equal(helper.send("clear"), true);
  assert.deepEqual(first.written, ['{"type":"clear"}\n']);

  first.emit("close", 1, null);
  assert.equal(helper.running(), false);
  assert.equal(clock.timers[0].ms, 1_000);
  clock.fire();
  await settle();
  assert.equal(spawned.length, 2);
  spawned[1].proc.emit("close", 1, null);
  assert.equal(clock.timers[0].ms, 5_000);
  clock.fire();
  await settle();

  helper.restart();
  await settle();
  assert.equal(spawned[2].proc.ended, true);
  assert.equal(spawned.length, 4);
  helper.stop();
  await settle();
  assert.equal(spawned[3].proc.ended, true);
  assert.equal(clock.timers.filter(timer => timer.ms !== 1_500).length, 0);
  assert.equal(spawned.length, 4);
});

test("a helper that keeps failing fast is left stopped until it is started again", async () => {
  const { spawn, spawned } = fakeSpawn();
  const clock = fakeTimers();
  const log = [];
  const helper = createPointerHelper({ spawn, binary: () => "/app/pointer-helper", onEvent: () => {}, log: text => log.push(text),
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: () => 0 });
  helper.start();
  await settle();
  for (const wait of [1_000, 5_000, 15_000]) {
    spawned.at(-1).proc.emit("close", 1, null);
    assert.equal(clock.timers.at(-1).ms, wait);
    clock.fire();
    await settle();
  }
  assert.equal(spawned.length, 4);
  spawned.at(-1).proc.emit("close", 1, null);
  assert.equal(clock.timers.length, 0);
  assert.ok(log.includes("pointer helper keeps failing; left stopped"));
  helper.stop();
  helper.start();
  await settle();
  assert.equal(spawned.length, 5);
});

test("a helper that cannot be found or built is asked for again later", async () => {
  const { spawn, spawned } = fakeSpawn();
  const clock = fakeTimers();
  const log = [];
  let builds = 0;
  const helper = createPointerHelper({ spawn, binary: async () => { builds += 1; if (builds === 1) throw new Error("swift failed"); return "/dev/pointer-helper"; },
    onEvent: () => {}, log: text => log.push(text), setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  helper.start();
  await settle();
  assert.equal(spawned.length, 0);
  assert.match(log[0], /swift failed/);
  clock.fire();
  await settle();
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].path, "/dev/pointer-helper");
});

function harness({ flag = true, available = true, trusted = false } = {}) {
  const h = { requests: [], windows: [], opened: 0, logs: [], trusted, available, flag };
  const { spawn, spawned } = fakeSpawn();
  const clock = fakeTimers();
  h.spawned = spawned;
  h.clock = clock;
  class FakeBrowserWindow {
    constructor(options) {
      Object.assign(this, { options, destroyed: false, visible: false, bounds: null, focused: 0, protectedContent: false, shown: 0 });
      this.events = new EventEmitter();
      this.webContents = Object.assign(new EventEmitter(), { sent: [], send: (...message) => this.webContents.sent.push(message), setWindowOpenHandler() {} });
      h.windows.push(this);
    }
    on(...args) { this.events.on(...args); }
    setAlwaysOnTop(...args) { this.top = args; }
    setVisibleOnAllWorkspaces(...args) { this.spaces = args; }
    setContentProtection(on) { this.protectedContent = on; }
    setBounds(bounds) { this.bounds = bounds; }
    showInactive() { this.visible = true; this.shown += 1; }
    focus() { this.focused += 1; }
    hide() { this.visible = false; }
    isVisible() { return this.visible; }
    loadURL(url) { this.url = url; return Promise.resolve(); }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
  }
  h.point = createPointAndAsk({
    BrowserWindow: FakeBrowserWindow,
    screen: { getAllDisplays: () => [MAIN, LEFT] },
    request: async (route, init = {}) => {
      h.requests.push([route, init.method ?? "GET", init.body ?? null]);
      if (init.method === "PATCH") { h.flag = JSON.parse(init.body).features.pointAndAsk; return new Response("{}", { status: 200 }); }
      if (h.down) throw new Error("server still starting");
      return new Response(JSON.stringify({ features: { pointAndAsk: h.flag } }), { status: 200 });
    },
    origin: () => "http://127.0.0.1:8799",
    available: () => h.available,
    helperPath: () => "/app/pointer-helper",
    isTrusted: () => h.trusted,
    openAccessibility: () => { h.opened += 1; },
    spawn, ownerPid: 9, log: text => h.logs.push(text),
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: () => 0,
    t: key => `t:${key}`,
  });
  h.helper = () => spawned.at(-1)?.proc;
  h.card = () => h.windows.at(-1);
  return h;
}

const POINT = { type: "point", point: { x: 110, y: 210 }, rect: { x: 100, y: 200, width: 80, height: 24 }, source: "accessibility",
  app: { name: "Notes", bundleId: "com.apple.Notes", pid: 7 }, element: { role: "AXButton", title: "Save", rect: { x: 100, y: 200, width: 80, height: 24 } } };

test("nothing starts while the switch is off, or away from this computer's own server", async () => {
  const off = harness({ flag: false });
  off.point.start();
  await settle();
  assert.deepEqual(off.requests, [["/api/config", "GET", null]]);
  assert.equal(off.spawned.length, 0);
  assert.equal(off.clock.timers.length, 0, "the flag is not polled");
  assert.deepEqual(off.point.state(), { available: true, enabled: false, accessibility: false });

  const away = harness({ available: false });
  away.point.start();
  await settle();
  assert.equal(away.spawned.length, 0);
  assert.equal(away.requests.length, 0);
  assert.equal(away.clock.timers.length, 0);
  assert.deepEqual(away.point.state(), { available: false, enabled: false, accessibility: false });
  assert.deepEqual(await away.point.set(true), { available: false, enabled: false, accessibility: false });
  assert.equal(away.requests.filter(([, method]) => method === "PATCH").length, 0);
});

test("the flag is read again while this computer's server is starting, then only on a switch or home change", async () => {
  const h = harness();
  h.down = true;
  h.point.start();
  await settle();
  const waits = [];
  while (h.clock.timers.length) { waits.push(h.clock.fire().ms); await settle(); }
  assert.deepEqual(waits, [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000, 30_000]);
  assert.equal(h.requests.length, 9);
  assert.equal(h.spawned.length, 0);
  h.down = false;
  h.point.refresh();
  await settle();
  assert.equal(h.requests.length, 10);
  assert.equal(h.spawned.length, 1);
  assert.equal(h.clock.timers.length, 0);
  h.point.close();
});

test("only macOS 14 and later run the helper", () => {
  assert.deepEqual(["13.6.9", "14.0", "15.3.1", "26.1", "", undefined, "x"].map(pointerSupported), [false, true, true, true, false, false, false]);
});

test("the switch is saved in this computer's config and starts or stops the helper; going away stops it", async () => {
  const h = harness({ flag: false });
  h.point.start();
  await settle();
  assert.deepEqual(await h.point.set(true), { available: true, enabled: true, accessibility: false });
  assert.deepEqual(h.requests.at(-1), ["/api/config", "PATCH", '{"features":{"pointAndAsk":true}}']);
  await settle();
  assert.equal(h.spawned.length, 1);
  assert.deepEqual(h.helper().written.map(text => JSON.parse(text)), [{ type: "strings", needsAccess: "t:native.point.needsAccess", allow: "t:native.point.allow" }]);
  h.available = false;
  h.point.refresh();
  await settle();
  assert.equal(h.helper().ended, true);
  h.available = true;
  h.point.refresh();
  await settle();
  assert.equal(h.spawned.length, 2);
  await h.point.set(false);
  await settle();
  assert.equal(h.helper().ended, true);
  h.point.close();
});

test("a point opens the input beside it in the app's own session; Escape and the input's own close clear the outline", async () => {
  const h = harness();
  h.point.start();
  await settle();
  h.helper().say({ type: "ready", protocol: 1, accessibility: true, screenRecording: true });
  assert.equal(h.point.state().accessibility, true);
  h.helper().say(POINT);
  const card = h.card();
  assert.equal(card.url, "http://127.0.0.1:8799/point");
  assert.equal(card.options.type, "panel");
  assert.notEqual(card.options.focusable, false);
  assert.equal(card.options.webPreferences.session, undefined);
  assert.equal(card.options.webPreferences.partition, undefined);
  assert.equal(card.options.webPreferences.sandbox, true);
  assert.equal(card.protectedContent, true);
  assert.deepEqual(card.top, [true, "screen-saver"]);
  assert.equal(isTalkPanel(card), true);
  assert.deepEqual(card.bounds, { x: 192, y: 200, width: POINT_CARD.width, height: POINT_CARD.height });
  assert.equal(card.visible, false);
  card.webContents.emit("did-finish-load");
  assert.equal(card.visible, true);
  assert.equal(card.focused, 1);
  assert.deepEqual(card.webContents.sent, [["point-card:show", { app: POINT.app, label: "Save", role: "AXButton", rect: POINT.rect, source: "accessibility", windowTitle: null, side: "right" }]]);

  h.helper().say({ type: "escape" });
  assert.equal(card.visible, false);
  assert.deepEqual(h.helper().written.slice(1), ['{"type":"clear"}\n']);

  h.helper().say({ ...POINT, rect: { x: 1300, y: 10, width: 100, height: 24 } });
  assert.equal(h.windows.length, 1);
  assert.equal(card.visible, true);
  assert.equal(card.webContents.sent.at(-1)[1].side, "left");
  card.webContents.emit("ipc-message", {}, "point-card:close");
  assert.equal(card.visible, false);
  assert.equal(h.helper().written.filter(text => text.includes("clear")).length, 2);

  h.helper().say(POINT);
  assert.equal(card.visible, true);
  card.events.emit("blur");
  assert.equal(card.visible, false, "clicking elsewhere closes the input");
  assert.equal(h.helper().written.filter(text => text.includes("clear")).length, 3);

  h.point.cancel();
  assert.equal(h.helper().written.at(-1), '{"type":"cancel"}\n');

  h.helper().say({ type: "triple-tap" });
  assert.equal(card.visible, false);
  assert.equal(h.logs.some(text => /triple/i.test(text)), false);
  h.point.close();
  assert.equal(card.destroyed, true);
});

test("an input page that fails to load is dropped, and the next point makes a new one", async () => {
  const h = harness();
  h.point.start();
  await settle();
  h.helper().say(POINT);
  const first = h.card();
  first.webContents.emit("did-fail-load", {}, -3, "aborted", "http://127.0.0.1:8799/point", true);
  assert.equal(first.destroyed, false);
  first.webContents.emit("did-fail-load", {}, -102, "refused", "http://127.0.0.1:8799/point", true);
  assert.equal(first.destroyed, true);
  assert.equal(h.helper().written.filter(text => text.includes("clear")).length, 1);
  h.helper().say(POINT);
  assert.equal(h.windows.length, 2);
  assert.notEqual(h.card(), first);
  h.point.close();
});

test("Allow opens the Accessibility pane, and a new helper starts once macOS says yes", async () => {
  const h = harness();
  h.point.start();
  await settle();
  const first = h.helper();
  h.helper().say({ type: "allow" });
  assert.equal(h.opened, 1);
  const watch = h.clock.timers.find(timer => timer.ms === 2_000);
  assert.ok(watch);
  h.clock.timers.splice(h.clock.timers.indexOf(watch), 1);
  watch.run();
  assert.equal(h.helper(), first);
  h.trusted = true;
  h.clock.timers.find(timer => timer.ms === 2_000).run();
  await settle();
  assert.equal(first.ended, true);
  assert.notEqual(h.helper(), first);
  h.point.close();
});
