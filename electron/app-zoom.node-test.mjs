import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { createAppZoom, registerAppZoom, ZOOM_STEPS, zoomPercent, zoomStep } from "./app-zoom.mjs";
import { createDesktopPrefs } from "./desktop-prefs.mjs";

function fakeWindow(zoom = 1) {
  const sent = [], navigated = [];
  const webContents = {
    zoom,
    isDestroyed: () => false,
    getZoomFactor() { return this.zoom; },
    setZoomFactor(factor) { this.zoom = factor; },
    send: (...args) => sent.push(args),
    on: (event, listener) => { assert.equal(event, "did-navigate"); navigated.push(listener); },
  };
  return { win: { isDestroyed: () => false, webContents }, sent, navigate() { for (const listener of navigated) listener(); } };
}

function memoryPrefs(record = null) {
  let saved = record;
  return { prefs: createDesktopPrefs({ read: () => saved, write: (value) => { saved = structuredClone(value); } }), saved: () => saved };
}

test("zoom steps in and out one step at a time, stops at either end, and leaves a factor between steps for its neighbour", () => {
  assert.equal(zoomStep(1, 1), 1.1);
  assert.equal(zoomStep(1, -1), 0.9);
  assert.equal(zoomStep(ZOOM_STEPS.at(-1), 1), ZOOM_STEPS.at(-1));
  assert.equal(zoomStep(ZOOM_STEPS[0], -1), ZOOM_STEPS[0]);
  assert.equal(zoomStep(1.2 ** 0.5, 1), 1.1, "Chromium's +0.5 level");
  assert.equal(zoomStep(1.2 ** 0.5, -1), 1);
  assert.equal(zoomStep(1.1 + 1e-9, 1), 1.25, "floating-point error at a step");
  assert.equal(zoomStep(1.1 - 1e-9, 1), 1.25);
  assert.equal(zoomStep(1.1 + 1e-9, -1), 1);
  assert.equal(zoomStep(Number.NaN, 1), 1.1);
  assert.equal(zoomPercent(0.67), 67);
  assert.equal(zoomPercent(1.25), 125);
  assert.equal(zoomPercent(0), 100);
});

test("from each of Chromium's own zoom levels, a step goes to the nearest step above or below", () => {
  for (let half = -8; half <= 8; half++) {
    const factor = 1.2 ** (half / 2);
    const above = ZOOM_STEPS.find((step) => step > factor) ?? ZOOM_STEPS.at(-1);
    const below = ZOOM_STEPS.findLast((step) => step < factor) ?? ZOOM_STEPS[0];
    assert.equal(zoomStep(factor, 1), above, `in from ${factor}`);
    assert.equal(zoomStep(factor, -1), below, `out from ${factor}`);
  }
});

test("until the person zooms from the app, the window keeps Chromium's own zoom and nothing is saved", () => {
  const { win, navigate } = fakeWindow(1.2);
  const { prefs, saved } = memoryPrefs();
  const zoom = createAppZoom({ prefs: () => prefs, target: () => win });
  zoom.attach(win);
  assert.deepEqual(zoom.state(), { factor: 1.2, percent: 120 });
  navigate();
  assert.equal(win.webContents.zoom, 1.2);
  assert.equal(saved(), null);
});

test("a zoom chosen in the app is saved, told to the page, and put back on every page the window loads after", () => {
  const { win, sent, navigate } = fakeWindow();
  const { prefs, saved } = memoryPrefs();
  const zoom = createAppZoom({ prefs: () => prefs, target: () => win });
  zoom.attach(win);
  assert.deepEqual(zoom.zoomIn(), { factor: 1.1, percent: 110 });
  assert.deepEqual(zoom.zoomIn(), { factor: 1.25, percent: 125 });
  assert.equal(win.webContents.zoom, 1.25);
  assert.equal(saved().zoom, 1.25);
  assert.deepEqual(sent.at(-1), ["app-zoom:changed", { factor: 1.25, percent: 125 }]);
  win.webContents.zoom = 1;
  navigate();
  assert.equal(win.webContents.zoom, 1.25, "a Cloud's page gets the same zoom");
  assert.equal(sent.length, 3);
  assert.deepEqual(zoom.zoomOut(), { factor: 1.1, percent: 110 });
  assert.deepEqual(zoom.reset(), { factor: 1, percent: 100 });
  assert.equal(saved().zoom, 1);
});

test("the saved zoom survives a restart, and a record that is not a step is ignored", () => {
  const { win } = fakeWindow(1.5);
  assert.deepEqual(createAppZoom({ prefs: () => memoryPrefs({ zoom: 0.8 }).prefs, target: () => win }).state(), { factor: 0.8, percent: 80 });
  for (const bad of [0.81, "1.25", 9, null]) {
    assert.equal(memoryPrefs({ zoom: bad }).prefs.zoom(), null, String(bad));
  }
  const { prefs, saved } = memoryPrefs();
  prefs.setZoom(3);
  assert.equal(saved(), null);
});

test("with no window yet, zooming saves the choice and reports it", () => {
  const { prefs } = memoryPrefs();
  const zoom = createAppZoom({ prefs: () => prefs, target: () => null });
  assert.deepEqual(zoom.zoomOut(), { factor: 0.9, percent: 90 });
  assert.equal(prefs.zoom(), 0.9);
});

test("main answers the app window's pages only", async () => {
  const handlers = new Map();
  const { win } = fakeWindow();
  const zoom = createAppZoom({ prefs: () => memoryPrefs().prefs, target: () => win });
  registerAppZoom({ ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, zoom, allowed: (event) => event.app === true });
  assert.deepEqual([...handlers.keys()], ["app-zoom:state", "app-zoom:in", "app-zoom:out", "app-zoom:reset"]);
  assert.deepEqual(await handlers.get("app-zoom:in")({ app: true }), { factor: 1.1, percent: 110 });
  for (const channel of handlers.keys()) assert.throws(() => handlers.get(channel)({ app: false }), /only available in this app's window/, channel);
});

const PRELOAD = readFileSync(new URL("./preload.cjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const LOCAL = "http://127.0.0.1:18799";
function preload(origin, activation) {
  let bridge = null;
  const invoked = [], heard = new Map();
  vm.runInNewContext(PRELOAD, {
    process: { platform: "win32", argv: [`--omb-local-origin=${LOCAL}`] },
    location: { origin }, navigator: { userActivation: { isActive: activation } }, TextEncoder, localStorage: { getItem: () => null },
    require: () => ({ webUtils: {}, contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } },
      ipcRenderer: { on(channel, handler) { heard.set(channel, handler); }, removeListener(channel) { heard.delete(channel); }, send() {}, sendSync: () => undefined,
        invoke: (...args) => { invoked.push(args); return Promise.resolve({ factor: 1, percent: 100 }); } } }),
  });
  return { bridge, invoked, heard };
}

test("every page of the window gets the zoom; a server's page changes it only from the person's click or key", async () => {
  const local = preload(LOCAL, false);
  await local.bridge.appZoom.zoomIn();
  assert.deepEqual(local.invoked, [["app-zoom:in"]]);

  const server = preload("https://bots.example.test", false);
  assert.equal(typeof server.bridge.appZoom.state, "function");
  await server.bridge.appZoom.state();
  for (const name of ["zoomIn", "zoomOut", "reset"]) await assert.rejects(server.bridge.appZoom[name](), /Choose a zoom command/, name);
  assert.deepEqual(server.invoked, [["app-zoom:state"]]);

  const clicked = preload("https://bots.example.test", true);
  await clicked.bridge.appZoom.reset();
  await clicked.bridge.appZoom.zoomOut();
  assert.deepEqual(clicked.invoked, [["app-zoom:reset"], ["app-zoom:out"]]);
});

test("a page hears every change to the window's zoom until it stops listening", () => {
  const { bridge, heard } = preload(LOCAL, false);
  const states = [];
  const stop = bridge.appZoom.onChange((state) => states.push(state));
  heard.get("app-zoom:changed")({}, { factor: 1.5, percent: 150 });
  assert.deepEqual(states, [{ factor: 1.5, percent: 150 }]);
  stop();
  assert.equal(heard.has("app-zoom:changed"), false);
});
