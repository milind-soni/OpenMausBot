import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { mkdtempSync, existsSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPointAndAsk, pointerSupported, sweepPictureFolders } from "./point-main.mjs";
import { createPointerHelper } from "./point-helper.mjs";
import { captureAnchor, cardBounds, displayFor, POINT_CARD } from "./point-panels.mjs";
import { parsePointerLine, pointerCommand, screenPick } from "./point-protocol.mjs";
import { isTalkPanel } from "./talk-panel.mjs";

const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve)); };
const line = value => JSON.stringify(value);
const MAIN = { bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 875 } };
const LEFT = { bounds: { x: -1920, y: -180, width: 1920, height: 1080 }, workArea: { x: -1920, y: -180, width: 1920, height: 1080 } };

const CAPTURE = {
  type: "capture", id: 1, what: "trail", point: { x: 140, y: 212 }, display: { x: 0, y: 0, width: 1440, height: 900 },
  path: [[100, 200, 0], [120, 190, 80], [140, 212, 200]],
  app: { name: "Notes", bundleId: "com.apple.Notes", pid: 7 }, windowTitle: "Groceries",
  element: { role: "AXButton", title: "Save", rect: { x: 120, y: 200, width: 80, height: 24 } },
};

test("the helper's lines become events; anything else is dropped", () => {
  assert.deepEqual(parsePointerLine(line({ type: "ready", protocol: 3, accessibility: true, screenRecording: false })), { type: "ready", accessibility: true, screenRecording: false });
  assert.equal(parsePointerLine(line({ type: "ready", protocol: 1, accessibility: true })), null, "a helper from before captures is not spoken to");
  assert.deepEqual(parsePointerLine(line({ type: "triple-tap" })), { type: "triple-tap" });
  assert.deepEqual(parsePointerLine(line({ type: "cancel", reason: "key" })), { type: "cancel", reason: "key" });
  assert.equal(parsePointerLine(line({ type: "cancel", reason: "bored" })), null);
  assert.deepEqual(parsePointerLine(line({ type: "needs-access", point: { x: 3, y: 4 } })), { type: "needs-access", point: { x: 3, y: 4 } });
  assert.deepEqual(parsePointerLine(line({ type: "screen-access", screenRecording: true })), { type: "screen-access", screenRecording: true });
  const capture = parsePointerLine(line({ ...CAPTURE, windowTitle: "x".repeat(500), icon: "data:image/png;base64,iVBORw0KGgo=", element: { ...CAPTURE.element, value: 3 } }));
  assert.deepEqual(capture.app, { name: "Notes", bundleId: "com.apple.Notes", pid: 7 });
  assert.deepEqual(capture.element, CAPTURE.element);
  assert.deepEqual(capture.path, CAPTURE.path);
  assert.equal(capture.windowTitle.length, 200);
  assert.equal(capture.icon, "data:image/png;base64,iVBORw0KGgo=");
  assert.equal(parsePointerLine(line({ ...CAPTURE, icon: "javascript:alert(1)" })).icon, undefined);
  assert.equal(parsePointerLine(line({ ...CAPTURE, what: "spot", path: undefined })).path, undefined);
  for (const bad of ["", "nope", "[]", line({ ...CAPTURE, path: undefined }), line({ ...CAPTURE, path: [[1, 2, 0]] }), line({ ...CAPTURE, what: "box" }),
    line({ ...CAPTURE, display: { x: 0, y: 0, width: -1, height: 2 } }), line({ ...CAPTURE, id: "1" }), line({ type: "click" }), "x".repeat(70_000)]) {
    assert.equal(parsePointerLine(bad), null, bad.slice(0, 40));
  }
  assert.deepEqual(parsePointerLine(line({ type: "picture", id: 1, file: "/tmp/p/screen-1-2.jpg", width: 1600, height: 1000 })), { type: "picture", id: 1, file: "/tmp/p/screen-1-2.jpg", width: 1600, height: 1000 });
  assert.deepEqual(parsePointerLine(line({ type: "picture", id: 1, error: "no-access" })), { type: "picture", id: 1, error: "no-access" });
  assert.equal(parsePointerLine(line({ type: "picture", id: 1, file: "relative.jpg", width: 1, height: 1 })), null);
  // Security: what was typed, or a password, never comes through, whatever the helper sends.
  for (const typed of [{ role: "AXTextField", subrole: "AXSecureTextField" }, { role: "AXTextArea" }, { role: "AXTextField", subrole: "AXSearchField" }]) {
    const sent = parsePointerLine(line({ ...CAPTURE, element: { ...typed, value: "hunter2", rect: { x: 0, y: 0, width: 9, height: 9 } }, startElement: { ...typed, value: "draft", rect: { x: 0, y: 0, width: 9, height: 9 } } }));
    assert.equal(sent.element.value, undefined);
    assert.equal(sent.startElement.value, undefined);
  }
  assert.equal(pointerCommand("clear"), '{"type":"clear"}\n');
  assert.deepEqual(JSON.parse(pointerCommand("strings", { type: "quit", allow: "Allow" })), { type: "strings", allow: "Allow" });
  assert.equal(pointerCommand("cancel"), '{"type":"cancel"}\n');
});

test("a capture becomes the screen pick a send carries, counted from its display's top left", () => {
  const onLeft = { ...CAPTURE, point: { x: -1800, y: 40 }, display: { x: -1920, y: -180, width: 1920, height: 1080 }, path: [[-1900, 0, 0], [-1800, 40, 90]],
    element: { role: "AXButton", title: "Save", rect: { x: -1820, y: 30, width: 40, height: 20 } } };
  assert.deepEqual(screenPick(onLeft), {
    kind: "screen", what: "trail", app: { name: "Notes", bundleId: "com.apple.Notes" }, windowTitle: "Groceries",
    display: { width: 1920, height: 1080 }, point: { x: 120, y: 220 }, path: [[20, 180, 0], [120, 220, 90]],
    element: { role: "AXButton", title: "Save", rect: { x: 100, y: 210, width: 40, height: 20 } },
  });
  assert.deepEqual(Object.keys(screenPick({ ...CAPTURE, what: "spot", path: undefined, app: undefined, windowTitle: undefined, element: undefined })).sort(), ["display", "kind", "point", "what"]);
});

test("a box dragged with the area keys becomes an area pick whose picture is the box alone", () => {
  const boxed = { ...CAPTURE, what: "area", path: undefined, point: { x: -1700, y: 60 }, display: { x: -1920, y: -180, width: 1920, height: 1080 }, area: { x: -1800, y: 0, width: 200, height: 120 } };
  const event = parsePointerLine(line(boxed));
  assert.deepEqual(event.area, { x: -1800, y: 0, width: 200, height: 120 });
  assert.equal(event.path, undefined);
  const pick = screenPick(event);
  assert.equal(pick.what, "area");
  assert.deepEqual(pick.area, { x: 120, y: 180, width: 200, height: 120 });
  assert.deepEqual(pick.pictureRect, pick.area, "the picture covers the box only");
  for (const bad of [{ ...boxed, area: undefined }, { ...boxed, area: { x: 0, y: 0, width: 0, height: 10 } }, { ...boxed, area: { x: 0, y: 0, width: 10 } }]) {
    assert.equal(parsePointerLine(line(bad)), null);
  }
  assert.equal(parsePointerLine(line({ ...CAPTURE, area: { x: 0, y: 0, width: 10, height: 10 } })).area, undefined, "only an area carries a box");
});

test("the input opens under what was pointed at, its left edge on it, else above; inside the work area", () => {
  const { inset, gap } = POINT_CARD;
  const size = { width: 300, height: 76 };
  assert.deepEqual(cardBounds({ x: 100, y: 200, width: 80, height: 24 }, [MAIN], size), { side: "below", bounds: { x: 100 - inset, y: 224 + gap - inset, width: 300, height: 76 } });
  const low = cardBounds({ x: 100, y: 820, width: 80, height: 24 }, [MAIN], size);
  assert.equal(low.side, "above");
  assert.equal(low.bounds.y, 820 - gap + inset - 76);
  const right = cardBounds({ x: 1400, y: 200, width: 30, height: 20 }, [MAIN], size);
  assert.equal(right.bounds.x + right.bounds.width, 1440 - POINT_CARD.margin + inset);
  assert.equal(cardBounds({ x: 100, y: 820, width: 80, height: 24 }, [MAIN], { width: 400, height: 500 }, "below").side, "below", "a side once chosen is kept as the page grows");
  assert.equal(displayFor({ x: -500, y: 100, width: 40, height: 20 }, [MAIN, LEFT]), LEFT);
  assert.equal(displayFor({ x: 5000, y: 100, width: 40, height: 20 }, [LEFT, MAIN]), MAIN);
  const edge = cardBounds({ x: -60, y: -170, width: 50, height: 20 }, [MAIN, LEFT], size);
  assert.ok(edge.bounds.x + edge.bounds.width <= -8 + inset && edge.bounds.y >= -180, JSON.stringify(edge.bounds));
});

test("the input sits under a small element let go over, else under the trail, else under the pointer", () => {
  assert.deepEqual(captureAnchor(CAPTURE), CAPTURE.element.rect);
  assert.deepEqual(captureAnchor({ ...CAPTURE, element: { rect: { x: 0, y: 0, width: 1400, height: 800 } } }), { x: 100, y: 190, width: 40, height: 22 });
  assert.deepEqual(captureAnchor({ ...CAPTURE, path: undefined, element: undefined }), { x: 136, y: 208, width: 8, height: 34 });
  const area = { x: 300, y: 200, width: 400, height: 250 };
  assert.deepEqual(captureAnchor({ ...CAPTURE, what: "area", path: undefined, point: { x: 500, y: 325 }, area, element: { role: "AXButton", rect: { x: 480, y: 315, width: 60, height: 20 } } }), area,
    "the input sits by the box dragged, never over it");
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

function harness({ paired = null, cloudPage = null, flag = true, available = true, trusted = false, localVoice = null, speech = null } = {}) {
  const h = { requests: [], windows: [], opened: 0, logs: [], links: [], external: [], screenPane: 0, menus: 0, trusted, available, flag, tmp: mkdtempSync(path.join(os.tmpdir(), "omb-point-harness-")) };
  const { spawn, spawned } = fakeSpawn();
  const clock = fakeTimers();
  h.spawned = spawned;
  h.clock = clock;
  class FakeBrowserWindow {
    static getFocusedWindow() { return h.front ?? null; }
    constructor(options) {
      Object.assign(this, { options, destroyed: false, visible: false, bounds: null, focused: 0, protectedContent: false, shown: 0 });
      this.events = new EventEmitter();
      this.webContents = Object.assign(new EventEmitter(), { sent: [], send: (...message) => this.webContents.sent.push(message), setWindowOpenHandler: handler => { this.webContents.windowOpen = handler; }, reloads: 0, reload: () => { this.webContents.reloads += 1; } });
      this.webContents.ipc = { handle: (name, handler) => { this.invoke = handler; } };
      h.windows.push(this);
    }
    on(...args) { this.events.on(...args); }
    setAlwaysOnTop(...args) { this.top = args; }
    setVisibleOnAllWorkspaces(...args) { this.spaces = args; }
    setContentProtection(on) { this.protectedContent = on; }
    setBounds(bounds) { this.bounds = bounds; }
    getBounds() { return this.bounds; }
    setPosition(x, y) { this.bounds = { ...this.bounds, x, y }; }
    showInactive() { this.visible = true; this.shown += 1; }
    moveTop() { this.raised = (this.raised ?? 0) + 1; }
    focus() { this.focused += 1; }
    hide() { this.visible = false; }
    isVisible() { return this.visible; }
    loadURL(url) { this.url = url; return Promise.resolve(); }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
    getMediaSourceId() { return "window:4821:0"; }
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
    paired, cloudPage, origin: () => cloudPage ? "https://mine.example.test" : "http://127.0.0.1:8799",
    available: () => h.available,
    helperPath: () => "/app/pointer-helper",
    isTrusted: () => h.trusted,
    openAccessibility: () => { h.opened += 1; },
    spawn, ownerPid: 9, log: text => h.logs.push(text),
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: () => 0,
    t: key => `t:${key}`,
    openLink: link => h.links.push(link),
    openExternal: link => h.external.push(link),
    openScreenRecording: () => { h.screenPane += 1; },
    tmpdir: h.tmp, env: {}, packaged: true, changed: () => { h.menus += 1; },
    ...(localVoice ? { localVoice, speech: speech ?? { start() {}, stop() {}, finish() {}, busy: () => false } } : {}),
  });
  h.helper = () => spawned.at(-1)?.proc;
  h.card = () => h.windows.at(-1);
  return h;
}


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

test("the app's menu offers Point at something only while Show and tell runs, and it shows the crosshair without the keys", async () => {
  const h = harness({ flag: false });
  h.point.start();
  await settle();
  assert.equal(h.point.running(), false);
  assert.equal(h.menus, 0, "the menu is not built again for nothing");
  h.point.pointAt();
  assert.equal(h.spawned.length, 0);
  await h.point.set(true);
  await settle();
  assert.equal(h.point.running(), true);
  assert.equal(h.menus, 1);
  h.point.pointAt();
  assert.deepEqual(JSON.parse(h.helper().written.at(-1)), { type: "point-at" });
  h.available = false;
  h.point.refresh();
  await settle();
  assert.equal(h.point.running(), false);
  assert.equal(h.menus, 2, "going away takes it off the menu");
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
  const written = h.helper().written.map(text => JSON.parse(text));
  assert.deepEqual(written.slice(0, 2), [
    { type: "strings", needsAccess: "t:native.point.needsAccess", allow: "t:native.point.allow" },
    { type: "look", accent: "#1084fe", dark: false, bot: "" },
  ]);
  assert.equal(written[2].type, "pictures");
  assert.ok(written[2].directory.startsWith(path.join(h.tmp, "omb-point-")));
  assert.equal(h.windows.length, 1, "the input's page loads ahead of the first capture");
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

test("a capture lands in the input under it in the app's own session; more captures join it; Escape and close clear it", async () => {
  const h = harness();
  h.point.start();
  await settle();
  h.helper().say({ type: "ready", protocol: 3, accessibility: true, screenRecording: true });
  assert.equal(h.point.state().accessibility, true);
  const card = h.card();
  assert.equal(card.url, "http://127.0.0.1:8799/point");
  assert.equal(card.options.type, "panel");
  assert.equal(card.options.movable, false);
  assert.notEqual(card.options.focusable, false);
  assert.equal(card.options.webPreferences.session, undefined);
  assert.equal(card.options.webPreferences.partition, undefined);
  assert.equal(card.options.webPreferences.sandbox, true);
  assert.equal(card.protectedContent, false, "screen recordings and screen sharing see it");
  assert.deepEqual(card.top, [true, "screen-saver"]);
  assert.equal(isTalkPanel(card), true);
  card.webContents.emit("did-finish-load");
  card.webContents.emit("ipc-message", {}, "point-card:size", { width: 300, height: 76 });
  assert.equal(card.visible, false, "nothing shows before a capture");

  h.helper().say({ ...CAPTURE, icon: "data:image/png;base64,AAAA" });
  assert.equal(card.visible, true);
  assert.equal(card.focused, 1);
  assert.deepEqual(card.bounds, cardBounds(CAPTURE.element.rect, [MAIN, LEFT], POINT_CARD).bounds);
  const [channel, view] = card.webContents.sent.at(-1);
  assert.equal(channel, "point-card:capture");
  assert.equal(view.id, 1);
  assert.equal(view.app, "Notes");
  assert.equal(view.icon, "data:image/png;base64,AAAA");
  assert.deepEqual(view.pick, screenPick(CAPTURE));

  const dir = JSON.parse(h.helper().written.find(text => text.includes('"pictures"'))).directory;
  writeFileSync(path.join(dir, "screen-1-9.jpg"), "jpeg");
  h.helper().say({ type: "picture", id: 1, file: path.join(dir, "screen-1-9.jpg"), width: 1600, height: 1000 });
  const [pictureChannel, picture] = card.webContents.sent.at(-1);
  assert.equal(pictureChannel, "point-card:picture");
  assert.equal(String(picture.bytes), "jpeg");
  assert.equal(existsSync(path.join(dir, "screen-1-9.jpg")), false);
  h.helper().say({ ...CAPTURE, id: 2 });
  h.helper().say({ type: "picture", id: 2, file: "/etc/passwd", width: 1, height: 1 });
  assert.deepEqual(card.webContents.sent.at(-1), ["point-card:picture", { id: 2, error: "failed", asked: false }]);

  const placed = card.bounds;
  h.helper().say({ ...CAPTURE, id: 3, point: { x: 900, y: 600 }, element: undefined, path: undefined, what: "spot" });
  assert.deepEqual(card.bounds, placed, "a second capture joins the open input where it is");
  assert.equal(card.webContents.sent.at(-1)[1].id, 3);
  assert.ok(card.raised >= 1, "and puts it back in front, in case macOS took it off screen");
  assert.equal(card.focused, 1, "without taking the keys again");

  card.webContents.emit("ipc-message", {}, "point-card:size", { width: 380, height: 300 });
  assert.equal(card.bounds.width, 380);
  assert.equal(card.bounds.height, 300);
  card.webContents.emit("ipc-message", {}, "point-card:drag", { dx: 30, dy: -10 });
  assert.equal(card.bounds.x, placed.x + 30);
  card.webContents.emit("ipc-message", {}, "point-card:size", { width: 380, height: 320 });
  assert.equal(card.bounds.x, placed.x + 30, "once dragged it stays where it was put");

  card.webContents.emit("ipc-message", {}, "point-card:mode", { chat: true, busy: true });
  card.events.emit("blur");
  assert.equal(card.visible, true, "a chat with a reply on its way stays when the person clicks elsewhere");
  card.webContents.emit("ipc-message", {}, "point-card:mode", { chat: true, busy: false });
  card.events.emit("blur");
  assert.equal(card.visible, false);
  assert.equal(h.helper().written.filter(text => text.includes("clear")).length, 1);
  assert.equal(card.webContents.sent.at(-1)[0], "point-card:reset");

  h.helper().say(CAPTURE);
  assert.equal(card.visible, true);
  h.helper().say({ type: "escape" });
  assert.equal(card.visible, false);
  h.helper().say(CAPTURE);
  card.webContents.emit("ipc-message", {}, "point-card:close");
  assert.equal(card.visible, false);
  assert.equal(h.helper().written.filter(text => text.includes("clear")).length, 3);

  card.webContents.emit("ipc-message", {}, "point-card:look", { accent: "#ff0000", dark: true, bot: "Scout" });
  assert.deepEqual(JSON.parse(h.helper().written.at(-1)), { type: "look", accent: "#ff0000", dark: true, bot: "Scout" });
  card.webContents.emit("ipc-message", {}, "point-card:look", { accent: "red;", dark: false, bot: "Scout" });
  assert.equal(JSON.parse(h.helper().written.at(-1)).accent, "#ff0000");
  card.webContents.emit("ipc-message", {}, "point-card:open-in-app", { botId: "scout", threadId: "t-1" });
  card.webContents.emit("ipc-message", {}, "point-card:open-in-app", { botId: "../x", threadId: "t-1" });
  assert.deepEqual(h.links, ["openmausbot://thread/t-1?bot=scout"]);

  card.webContents.emit("ipc-message", {}, "point-card:allow-screen");
  assert.deepEqual(JSON.parse(h.helper().written.at(-1)), { type: "ask-screen-access" });
  const before = h.helper();
  before.say({ type: "screen-access", screenRecording: true });
  await settle();
  assert.deepEqual(card.webContents.sent.findLast(([name]) => name === "point-card:access")?.[1], { screenRecording: true, asked: true });
  assert.notEqual(h.helper(), before, "a fresh helper takes the new grant");

  h.point.cancel();
  assert.equal(h.helper().written.at(-1), '{"type":"cancel"}\n');
  h.helper().say({ type: "triple-tap" });
  assert.equal(h.logs.some(text => /triple/i.test(text)), false);
  h.point.close();
  assert.equal(card.destroyed, true);
  assert.equal(existsSync(dir), false, "the pictures' folder goes with it");
});

test("with the app's own window in front, its message box takes the capture and then its picture; a no goes to the input", async () => {
  const h = harness();
  h.point.start();
  await settle();
  const card = h.card();
  card.webContents.emit("did-finish-load");
  card.webContents.emit("ipc-message", {}, "point-card:size", { width: 300, height: 76 });
  const sent = [];
  const main = { isDestroyed: () => false, webContents: Object.assign(new EventEmitter(), { getURL: () => "http://127.0.0.1:8799/?bot=scout", send: (...message) => sent.push(message) }) };
  h.front = main;
  const dir = JSON.parse(h.helper().written.find(text => text.includes('"pictures"'))).directory;

  h.helper().say(CAPTURE);
  assert.deepEqual(sent.at(-1), ["point:main", "capture", { id: 1, pick: screenPick(CAPTURE), app: "Notes", icon: null }]);
  writeFileSync(path.join(dir, "screen-1-1.jpg"), "jpeg");
  h.helper().say({ type: "picture", id: 1, file: path.join(dir, "screen-1-1.jpg"), width: 1600, height: 1000 });
  assert.equal(sent.length, 1, "the picture waits for the window's answer");
  main.webContents.emit("ipc-message", {}, "point:taken", 1, true);
  assert.equal(sent.at(-1)[1], "picture");
  assert.equal(String(sent.at(-1)[2].bytes), "jpeg");
  assert.equal(card.visible, false, "the input stays shut");

  h.helper().say({ ...CAPTURE, id: 2 });
  main.webContents.emit("ipc-message", {}, "point:taken", 2, false);
  assert.equal(card.visible, true);
  assert.equal(card.webContents.sent.at(-1)[1].id, 2);
  h.helper().say({ ...CAPTURE, id: 3 });
  assert.equal(sent.at(-1)[2].id, 2, "an open input keeps every capture");
  assert.equal(card.webContents.sent.at(-1)[1].id, 3);
  card.webContents.emit("ipc-message", {}, "point-card:close");

  h.helper().say({ ...CAPTURE, id: 4 });
  h.clock.timers.find(timer => timer.ms === 400).run();
  assert.equal(card.webContents.sent.at(-1)[1].id, 4, "no answer in time goes to the input");
  card.webContents.emit("ipc-message", {}, "point-card:close");

  main.webContents.getURL = () => "https://cloud.example.com/";
  h.helper().say({ ...CAPTURE, id: 5 });
  assert.equal(sent.filter(([, kind]) => kind === "capture").length, 3, "a remote page is never told");
  h.point.close();
});

test("every capture says where it went and why; one the window cannot show, or takes too late, still reaches the input", async () => {
  const h = harness();
  h.point.start();
  await settle();
  const card = h.card();
  card.webContents.emit("did-finish-load");
  card.webContents.emit("ipc-message", {}, "point-card:size", { width: 300, height: 76 });
  const sent = [];
  const main = { isDestroyed: () => false, webContents: Object.assign(new EventEmitter(), { getURL: () => "http://127.0.0.1:8799/", send: (...message) => sent.push(message) }) };

  h.helper().say(CAPTURE);
  assert.equal(card.visible, true, "with no app window in front the input opens");
  assert.ok(h.logs.includes("point capture 1: the input (no app window in front)"));
  card.webContents.emit("ipc-message", {}, "point-card:close");

  h.front = main;
  h.helper().say({ ...CAPTURE, id: 2 });
  main.webContents.emit("ipc-message", {}, "point:taken", 2, false);
  assert.equal(card.visible, true, "a window with no single bot's message box showing sends it to the input");
  assert.ok(h.logs.includes("point capture 2: the input (the window has no single bot's message box showing)"));
  card.webContents.emit("ipc-message", {}, "point-card:close");

  h.helper().say({ ...CAPTURE, id: 3 });
  h.clock.timers.find(timer => timer.ms === 400).run();
  assert.equal(card.visible, true);
  assert.ok(h.logs.includes("point capture 3: the input (no answer in 400 ms)"));
  main.webContents.emit("ipc-message", {}, "point:taken", 3, true);
  assert.deepEqual(sent.at(-1), ["point:main", "drop", { id: 3 }], "a chip the window added too late is taken back");
  card.webContents.emit("ipc-message", {}, "point-card:close");

  h.helper().say({ ...CAPTURE, id: 4 });
  const cleared = h.helper().written.filter(text => text.includes('"clear"')).length;
  main.webContents.emit("ipc-message", {}, "point:taken", 4, true);
  assert.ok(h.logs.includes("point capture 4: the app's window (the window's message box took it)"));
  assert.equal(h.helper().written.filter(text => text.includes('"clear"')).length, cleared + 1, "the helper knows no input is open");
  main.webContents.getURL = () => "https://cloud.example.com/";
  const dir = JSON.parse(h.helper().written.find(text => text.includes('"pictures"'))).directory;
  writeFileSync(path.join(dir, "screen-4-1.jpg"), "jpeg");
  const before = sent.length;
  h.helper().say({ type: "picture", id: 4, file: path.join(dir, "screen-4-1.jpg"), width: 10, height: 10 });
  assert.equal(sent.length, before, "a window that went to another page since is not sent the picture");
  assert.equal(h.logs.some(text => /Notes|Groceries|Save/.test(text)), false, "the lines say nothing of what was pointed at");
  h.point.close();
});

test("captures keep counting across helper restarts; the input's window is left out of pictures; Screen Recording's pane opens after a no; reply links open in the browser", async () => {
  const h = harness();
  h.point.start();
  await settle();
  const card = h.card();
  card.webContents.emit("did-finish-load");
  card.webContents.emit("ipc-message", {}, "point-card:size", { width: 300, height: 76 });
  assert.ok(h.helper().written.some(text => text === '{"windows":[4821],"type":"exclude"}\n'));
  h.helper().say(CAPTURE);
  assert.equal(card.webContents.sent.at(-1)[1].id, 1);
  const first = h.helper();
  h.helper().say({ type: "screen-access", screenRecording: false });
  assert.equal(h.screenPane, 1, "macOS said no: its pane is the only way left");
  h.helper().say({ type: "screen-access", screenRecording: true });
  await settle();
  assert.notEqual(h.helper(), first);
  assert.ok(h.helper().written.some(text => text.includes('"exclude"')), "a new helper is told again");
  h.helper().say(CAPTURE);
  assert.equal(card.webContents.sent.at(-1)[1].id, 2, "the new helper's first capture is not the first one again");

  const open = card.webContents.windowOpen({ url: "https://example.com/a" });
  assert.deepEqual(open, { action: "deny" });
  card.webContents.windowOpen({ url: "javascript:alert(1)" });
  let prevented = false;
  card.webContents.emit("will-navigate", { preventDefault: () => { prevented = true; } }, "http://example.org/b");
  assert.equal(prevented, true);
  assert.deepEqual(h.external, ["https://example.com/a", "http://example.org/b"]);
  h.point.close();
});

test("an input whose page has not drawn stays hidden, and a page stuck that way loads again and is told everything again", async () => {
  const h = harness();
  h.point.start();
  await settle();
  const card = h.card();
  card.webContents.emit("did-finish-load");
  h.helper().say({ type: "ready", protocol: 3, accessibility: true, screenRecording: false });
  h.helper().say(CAPTURE);
  assert.equal(card.visible, false, "an empty window is never shown");
  h.clock.timers.find(timer => timer.ms === 5_000).run();
  assert.equal(card.webContents.reloads, 1);
  assert.ok(h.logs.includes("point input did not draw; loading it again"));
  card.webContents.emit("did-start-loading");
  card.webContents.sent.length = 0;
  card.webContents.emit("did-finish-load");
  assert.deepEqual(card.webContents.sent.map(([channel]) => channel), ["point-card:access", "point-card:capture"]);
  card.webContents.emit("ipc-message", {}, "point-card:size", { width: 320, height: 90 });
  assert.equal(card.visible, true);
  h.point.close();
});

test("only picture folders whose app has gone are swept", () => {
  const removed = [];
  sweepPictureFolders("/tmp", {
    list: () => ["omb-point-100-abc", "omb-point-200-def", "omb-point-300-ghi", "omb-point-xyz", "other"],
    alive: pid => pid === 200,
    remove: target => removed.push(target),
    own: 300,
  });
  assert.deepEqual(removed, [path.join("/tmp", "omb-point-100-abc")]);
});

test("an input page that fails to load is dropped, and the next capture makes a new one", async () => {
  const h = harness();
  h.point.start();
  await settle();
  const first = h.card();
  h.helper().say(CAPTURE);
  first.webContents.emit("did-fail-load", {}, -3, "aborted", "http://127.0.0.1:8799/point", true);
  assert.equal(first.destroyed, false);
  first.webContents.emit("did-fail-load", {}, -102, "refused", "http://127.0.0.1:8799/point", true);
  assert.equal(first.destroyed, true);
  assert.equal(h.helper().written.filter(text => text.includes("clear")).length, 1);
  h.helper().say(CAPTURE);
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

test("the input's mic stops when the input closes", async () => {
  const calls = [];
  const localVoice = { start: (win) => calls.push(["start", win]), finish: (win) => calls.push(["finish", win]), stop: (win) => calls.push(["stop", win]),
    available: () => true, ref: () => null, models: { inUse: () => null, chosen: () => true, state: () => ({ models: [] }) } };
  const h = harness({ localVoice });
  h.point.start();
  await settle();
  h.helper().say({ type: "ready", protocol: 3, accessibility: true, screenRecording: true });
  const card = h.card();
  card.webContents.emit("did-finish-load");
  h.helper().say(CAPTURE);
  card.webContents.emit("ipc-message", {}, "point-card:dictate", true);
  assert.deepEqual(calls, [["start", card]]);
  h.helper().say({ type: "escape" });
  assert.equal(card.visible, false);
  assert.deepEqual(calls.at(-1), ["stop", card]);
});

test("a picture delivered at fallback does not lose the decision needed to drop a late main-window capture", async () => {
  const h = harness();
  h.point.start(); await settle();
  const card = h.card();
  card.webContents.emit("did-finish-load");
  card.webContents.emit("ipc-message", {}, "point-card:size", { width: 300, height: 76 });
  const sent = [];
  h.front = { isDestroyed: () => false, webContents: Object.assign(new EventEmitter(), { getURL: () => "http://127.0.0.1:8799/", send: (...message) => sent.push(message) }) };
  h.helper().say(CAPTURE);
  h.helper().say({ type: "picture", id: 1, error: "no-access" });
  h.clock.timers.find(timer => timer.ms === 400).run();
  h.front.webContents.emit("ipc-message", {}, "point:taken", 1, true);
  assert.deepEqual(sent.at(-1), ["point:main", "drop", { id: 1 }]);
  h.point.close();
});

test("the popup releases consumed screenshots from its reload buffer", async () => {
  const h = harness();
  h.point.start(); await settle();
  const card = h.card();
  card.webContents.emit("did-finish-load");
  h.helper().say(CAPTURE);
  h.helper().say({ type: "picture", id: 1, error: "no-access" });
  h.helper().say({ ...CAPTURE, id: 2 });
  card.webContents.emit("ipc-message", {}, "point-card:retain", { ids: [2], through: 2 });
  card.webContents.sent.length = 0;
  card.webContents.emit("did-start-loading");
  card.webContents.emit("did-finish-load");
  assert.deepEqual(card.webContents.sent.filter(([channel]) => channel === "point-card:capture").map(([, value]) => value.id), [2]);
  assert.equal(card.webContents.sent.some(([channel]) => channel === "point-card:picture"), false);
  h.point.close();
});

test("a renderer acknowledgement never releases a newer capture still in transit", async () => {
  const h = harness(); h.point.start(); await settle();
  const card = h.card(); card.webContents.emit("did-finish-load");
  h.helper().say(CAPTURE); h.helper().say({ ...CAPTURE, id: 2 });
  card.webContents.emit("ipc-message", {}, "point-card:retain", { ids: [], through: 1 });
  card.webContents.sent.length = 0;
  h.helper().say({ type: "picture", id: 2, error: "no-access" });
  assert.equal(card.webContents.sent.some(([channel, value]) => channel === "point-card:picture" && value.id === 2), true);
  card.webContents.emit("did-start-loading"); card.webContents.emit("did-finish-load");
  assert.deepEqual(card.webContents.sent.filter(([channel]) => channel === "point-card:capture").map(([, value]) => value.id), [2]);
  h.point.close();
});

test("the reload buffer keeps only the newest 32 captures the popup has not released", async () => {
  const h = harness(); h.point.start(); await settle();
  const card = h.card(); card.webContents.emit("did-finish-load");
  for (let id = 1; id <= 40; id += 1) h.helper().say({ ...CAPTURE, id });
  card.webContents.sent.length = 0;
  card.webContents.emit("did-start-loading"); card.webContents.emit("did-finish-load");
  const replayed = card.webContents.sent.filter(([channel]) => channel === "point-card:capture").map(([, value]) => value.id);
  assert.deepEqual(replayed, Array.from({ length: 32 }, (_, index) => index + 9));
  h.point.close();
});

/** A local voice for Show and tell's trails: a model in use, or `model` downloading as the first use's. */
function trailVoice({ model = null } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "omb-point-voice-"));
  let files = 0;
  return {
    start() {}, finish() {}, stop() {}, warm() {}, hear: async () => null,
    available: () => true, ref: () => (model ? null : { id: "whisper-base" }), newFile: () => path.join(dir, `${++files}.pcm`),
    models: { inUse: () => null, chosen: () => !model, install: () => new Promise(() => {}), state: () => ({ models: model ? [model] : [] }) },
  };
}
const micSays = mic => ({ start() {}, stop() {}, finish() {}, busy: () => false, micStatus: async () => mic });
const TRAIL = { type: "trail", at: 1, startedAt: 0.9 };
/** The voice alerts the input's page was told since it was last reset. */
const alertsSinceReset = card => {
  const sent = card.webContents.sent;
  return sent.slice(sent.findLastIndex(([channel]) => channel === "point-card:reset") + 1).filter(([channel]) => channel === "point-card:voice-error").map(([, value]) => value.reason);
};

test("a refused mic's alert said before the input's page loaded reaches the input with the next capture", async () => {
  for (const loadsFirst of [false, true]) {
    const h = harness({ localVoice: trailVoice(), speech: micSays("denied") });
    h.point.start(); await settle();
    h.helper().say({ type: "ready", protocol: 3, accessibility: true, screenRecording: true });
    const card = h.card();
    h.helper().say(TRAIL); await settle();
    assert.deepEqual(card.webContents.sent, [], "a page still loading is told nothing yet");
    if (loadsFirst) card.webContents.emit("did-finish-load");
    h.helper().say(CAPTURE);
    if (!loadsFirst) card.webContents.emit("did-finish-load");
    card.webContents.emit("ipc-message", {}, "point-card:size", { width: 300, height: 76 });
    assert.equal(card.visible, true);
    assert.deepEqual(alertsSinceReset(card).slice(-1), ["permission"]);
    h.point.close();
  }
});

test("a refused mic's alert cleared by a reset before the input was seen is said again; once seen it stays quiet", async () => {
  const h = harness({ localVoice: trailVoice(), speech: micSays("denied") });
  h.point.start(); await settle();
  h.helper().say({ type: "ready", protocol: 3, accessibility: true, screenRecording: true });
  const card = h.card();
  card.webContents.emit("did-finish-load");
  card.webContents.emit("ipc-message", {}, "point-card:size", { width: 300, height: 76 });
  h.helper().say(TRAIL); await settle();
  assert.deepEqual(alertsSinceReset(card), ["permission"]);
  h.helper().say({ type: "escape" });
  assert.equal(card.webContents.sent.at(-1)[0], "point-card:reset", "the hidden input is reset, and the alert with it");
  assert.equal(card.visible, false);
  h.helper().say(CAPTURE);
  assert.equal(card.visible, true);
  assert.deepEqual(alertsSinceReset(card).slice(-1), ["permission"], "the input opens with the alert");

  card.webContents.emit("ipc-message", {}, "point-card:close");
  h.helper().say(TRAIL); await settle();
  h.helper().say({ ...CAPTURE, id: 2 });
  assert.equal(card.visible, true);
  card.webContents.emit("did-start-loading");
  card.webContents.emit("did-finish-load");
  assert.deepEqual(alertsSinceReset(card), [], "seen once, it is not said again, nor told to a page that loads again");
  h.point.close();
});

test("the first use's download says how far it is and how large the model is", async () => {
  const model = { id: "whisper-base", bytes: 147_000_000, installing: { done: 50, total: 200 } };
  const h = harness({ localVoice: trailVoice({ model }), speech: micSays("authorized") });
  h.point.start(); await settle();
  h.helper().say({ type: "ready", protocol: 3, accessibility: true, screenRecording: true });
  const card = h.card();
  card.webContents.emit("did-finish-load");
  h.helper().say(TRAIL); await settle();
  const ready = () => card.webContents.sent.filter(([channel]) => channel === "point-card:voice-ready").map(([, value]) => value);
  assert.deepEqual(ready().at(-1), { percent: 25, megabytes: 147 });
  delete model.bytes;
  model.installing = { done: 3_000_000, total: 12_400_000 };
  h.clock.timers.find(timer => timer.ms === 500).run();
  assert.deepEqual(ready().at(-1), { percent: 24, megabytes: 12 }, "without the model's size, the download's own");
  h.point.close();
});

test("a refused mic's alert said while the input is open is seen there, and not said again", async () => {
  const h = harness({ localVoice: trailVoice(), speech: micSays("denied") });
  h.point.start(); await settle();
  h.helper().say({ type: "ready", protocol: 3, accessibility: true, screenRecording: true });
  const card = h.card();
  card.webContents.emit("did-finish-load");
  card.webContents.emit("ipc-message", {}, "point-card:size", { width: 300, height: 76 });
  h.helper().say({ ...CAPTURE, what: "spot", path: undefined });
  assert.equal(card.visible, true);
  h.helper().say(TRAIL); await settle();
  assert.deepEqual(alertsSinceReset(card), ["permission"]);
  card.webContents.emit("ipc-message", {}, "point-card:close");
  h.helper().say({ ...CAPTURE, id: 2 });
  assert.equal(card.visible, true);
  assert.deepEqual(alertsSinceReset(card), []);
});

test("a triple tap records into a private folder; the finished recording lands in the input as one chip and its folder is gone", async () => {
  const h = harness();
  h.point.start();
  await settle();
  const helper = h.helper();
  h.card().webContents.emit("did-finish-load");
  h.card().webContents.emit("ipc-message", {}, "point-card:size", { width: 300, height: 76 });
  helper.say({ type: "triple-tap" });
  const start = JSON.parse(helper.written.at(-1));
  assert.equal(start.type, "record-start");
  assert.equal(start.stop, "t:native.point.stopRecording");
  assert.equal(path.dirname(start.directory), h.tmp);
  assert.match(path.basename(start.directory), /^omb-point-9-rec-/);
  helper.say({ type: "recording", state: "started", at: 5 });
  helper.say({ type: "triple-tap" });
  assert.equal(helper.written.at(-1), '{"type":"record-stop"}\n');
  writeFileSync(path.join(start.directory, "recording.mp4"), "video");
  writeFileSync(path.join(start.directory, "frame-1.jpg"), "frame");
  writeFileSync(path.join(start.directory, "timeline.json"), JSON.stringify({ video: "recording.mp4", durationMs: 4_000, display: { width: 1512, height: 982 }, steps: [{ kind: "click", at: 100, app: "Notes", frame: "frame-1.jpg" }] }));
  helper.say({ type: "recorded", directory: start.directory, ok: true });
  await settle();
  const [, view] = h.card().webContents.sent.find(([name]) => name === "point-card:recording") ?? [];
  assert.ok(view, "the input has the recording");
  assert.equal(view.pick.kind, "demonstration");
  assert.equal(view.pick.steps[0].picture, view.frames[0].name);
  assert.equal(String(view.video), "video");
  assert.equal(h.card().visible, true);
  assert.equal(existsSync(start.directory), false);
  h.point.close();
});

test("a Cloud card refuses a redirect, a subframe and replay on another page", async () => {
  const h = harness({ cloudPage: {} });
  h.point.start();
  await settle();
  const card = h.card(), page = card.webContents;
  page.mainFrame = { url: card.url };
  page.getURL = () => page.mainFrame.url;
  assert.equal(card.url, "https://mine.example.test/point");
  let blocked = false;
  page.emit("will-redirect", { preventDefault() { blocked = true; } }, "https://other.example.test/");
  assert.ok(blocked);
  page.emit("did-finish-load");
  page.emit("ipc-message", { senderFrame: {} }, "point-card:open-in-app", { botId: "a", threadId: "b" });
  assert.deepEqual(h.links, []);
  h.helper().say(CAPTURE);
  assert.ok(page.sent.some(([name]) => name === "point-card:capture"));
  page.sent.length = 0;
  page.emit("did-start-loading");
  page.mainFrame.url = "https://mine.example.test/login";
  page.emit("did-finish-load");
  assert.deepEqual(page.sent, []);
  assert.ok(card.destroyed);
  h.point.close();
});

test("only the chosen Cloud window receives a capture and switching away drops queued pictures", async () => {
  const sent = [];
  const page = Object.assign(new EventEmitter(), { getURL: () => "https://mine.example.test/", send: (...args) => sent.push(args) });
  page.mainFrame = { url: page.getURL(), send: page.send };
  const h = harness({ cloudPage: page });
  h.point.start();
  await settle();
  h.front = { webContents: page };
  h.helper().say(CAPTURE);
  assert.equal(sent[0][1], "capture");
  page.emit("ipc-message", { senderFrame: page.mainFrame }, "point:taken", 1, true);
  h.available = false;
  h.helper().say({ type: "picture", id: 1, error: "failed" });
  assert.equal(sent.length, 1);
  h.point.close();
  assert.equal(page.listenerCount("ipc-message"), 0);
  assert.equal(page.listenerCount("destroyed"), 0);
});

test("a Cloud capture panel only opens links while its destination is active", async () => {
  const h = harness({ cloudPage: {} });
  h.point.start();
  await settle();
  const card = h.card(), page = card.webContents;
  page.mainFrame = { url: card.url };
  page.getURL = () => page.mainFrame.url;
  page.emit("did-finish-load");
  const link = "https://example.test/reply";
  const open = () => {
    assert.equal(page.windowOpen({ url: link }).action, "deny");
    let blocked = false;
    page.emit("will-navigate", { preventDefault() { blocked = true; } }, link);
    assert.ok(blocked);
  };
  open();
  assert.deepEqual(h.external, [link, link]);
  h.available = false;
  open();
  assert.deepEqual(h.external, [link, link]);
  h.point.close();
});

test("only the live paired input main frame can request a capture send", async () => {
  const calls = [];
  const paired = { send: async draft => { calls.push(draft); return true; }, stop: () => calls.push("stop") };
  const h = harness({ paired });
  h.point.start(true);
  assert.equal(h.point.running(), false);
  await h.point.set(true);
  assert.deepEqual(h.requests, []);
  await settle();
  h.helper().say({ type: "ready", protocol: 3, accessibility: true, screenRecording: true });
  const card = h.card();
  assert.ok(card.options.webPreferences.additionalArguments?.includes("--paired-point"));
  const frame = { url: card.url };
  const page = card.webContents;
  page.mainFrame = frame;
  page.getURL = () => card.url;
  const event = { senderFrame: frame };
  page.emit("ipc-message", event, "point-card:size", { width: 300, height: 76 });
  page.emit("did-finish-load");
  assert.equal(await card.invoke(event, "hidden"), false);
  h.helper().say(CAPTURE);
  assert.equal(card.isVisible(), true);
  assert.equal(await card.invoke({ senderFrame: { url: card.url } }, "child"), false);
  const detached = { get senderFrame() { throw new Error("frame disposed"); } };
  assert.equal(await card.invoke(detached, "detached"), false);
  page.emit("ipc-message", detached, "point-card:cancel-send");
  page.mainFrame = { url: card.url };
  assert.equal(await card.invoke({ senderFrame: page.mainFrame }, "replacement"), false);
  const raised = card.raised;
  const delivered = page.sent.length;
  h.helper().say(CAPTURE);
  assert.equal(card.raised, raised);
  assert.equal(page.sent.length, delivered);
  page.emit("ipc-message", { senderFrame: page.mainFrame }, "point-card:cancel-send");
  assert.deepEqual(calls, []);
  page.mainFrame = frame;
  card.hide();
  assert.equal(await card.invoke(event, "hidden after paint"), false);
  card.showInactive();
  assert.equal(await card.invoke(event, "draft"), true);
  assert.deepEqual(calls, ["draft"]);
  page.emit("ipc-message", event, "point-card:cancel-send");
  assert.deepEqual(calls, ["draft", "stop"]);
  page.emit("did-start-loading");
  assert.deepEqual(calls, ["draft", "stop", "stop"]);
  page.emit("ipc-message", event, "point-card:cancel-send");
  assert.deepEqual(calls, ["draft", "stop", "stop"]);
  card.hide();
  page.emit("ipc-message", event, "point-card:size", { width: 310, height: 80 });
  const reloaded = { senderFrame: { url: card.url } };
  page.mainFrame = reloaded.senderFrame;
  page.emit("did-finish-load");
  assert.equal(card.isVisible(), false);
  assert.equal(await card.invoke(reloaded, "before paint"), false);
  page.emit("ipc-message", reloaded, "point-card:size", { width: 320, height: 88 });
  assert.equal(card.isVisible(), true);
  assert.equal(await card.invoke(event, "old frame"), false);
  assert.equal(await card.invoke(reloaded, "new draft"), true);
  assert.equal(calls.at(-1), "new draft");
  h.available = false;
  assert.equal(await card.invoke(reloaded, "stale"), false);
  h.point.close();
  assert.equal(calls.at(-1), "stop");
});

test("closing the paired window during a send cancels it and discards its captures", async () => {
  let pending = false;
  const paired = { send: () => { pending = true; }, stop: () => { pending = false; } };
  const h = harness({ paired });
  h.point.start(false);
  await h.point.set(true);
  await settle();
  h.helper().say({ type: "ready", protocol: 3, accessibility: true, screenRecording: true });
  function capture() {
    h.helper().say(CAPTURE);
    const card = h.card();
    const page = card.webContents;
    page.mainFrame = { url: card.url };
    page.getURL = () => card.url;
    page.emit("did-finish-load");
    page.emit("ipc-message", { senderFrame: page.mainFrame }, "point-card:size", { width: 300, height: 76 });
    return card;
  }
  const first = capture();
  first.invoke({ senderFrame: first.webContents.mainFrame }, "draft");
  assert.equal(pending, true);
  first.destroy();
  first.events.emit("closed");
  assert.equal(pending, false);
  const next = capture();
  assert.notEqual(next, first);
  assert.equal(next.webContents.sent.filter(([name]) => name === "point-card:capture").length, 1);
  h.point.close();
});
