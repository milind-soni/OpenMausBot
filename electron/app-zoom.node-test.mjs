import assert from "node:assert/strict";
import test from "node:test";
import { createAppZoom, ZOOM_STEPS, zoomPercent, zoomStep } from "./app-zoom.mjs";
import { createDesktopPrefs } from "./desktop-prefs.mjs";

function fakeWindow(zoom = 1) {
  const navigated = [];
  const webContents = {
    zoom,
    isDestroyed: () => false,
    getZoomFactor() { return this.zoom; },
    setZoomFactor(factor) { this.zoom = factor; },
    on: (event, listener) => { assert.equal(event, "did-navigate"); navigated.push(listener); },
  };
  return { win: { isDestroyed: () => false, webContents }, navigate() { for (const listener of navigated) listener(); } };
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

test("a zoom chosen in the app is saved and put back on every page the window loads after", () => {
  const { win, navigate } = fakeWindow();
  const { prefs, saved } = memoryPrefs();
  const zoom = createAppZoom({ prefs: () => prefs, target: () => win });
  zoom.attach(win);
  assert.deepEqual(zoom.zoomIn(), { factor: 1.1, percent: 110 });
  assert.deepEqual(zoom.zoomIn(), { factor: 1.25, percent: 125 });
  assert.equal(win.webContents.zoom, 1.25);
  assert.equal(saved().zoom, 1.25);
  win.webContents.zoom = 1;
  navigate();
  assert.equal(win.webContents.zoom, 1.25, "a Cloud's page gets the same zoom");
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

test("a key in another focused window zooms that window only, and the app window and its saved zoom stay as they are", () => {
  const main = fakeWindow();
  const other = fakeWindow(1.25);
  const { prefs, saved } = memoryPrefs({ zoom: 0.9 });
  const zoom = createAppZoom({ prefs: () => prefs, target: () => main.win });
  assert.deepEqual(zoom.zoomIn(other.win), { factor: 1.5, percent: 150 });
  assert.deepEqual(zoom.zoomOut(other.win), { factor: 1.25, percent: 125 });
  assert.deepEqual(zoom.reset(other.win), { factor: 1, percent: 100 });
  assert.equal(other.win.webContents.zoom, 1);
  assert.equal(main.win.webContents.zoom, 1);
  assert.equal(saved().zoom, 0.9);
  assert.deepEqual(zoom.zoomIn(main.win), { factor: 1, percent: 100 }, "the app window itself still steps its saved zoom");
  assert.equal(saved().zoom, 1);
  assert.deepEqual(zoom.zoomIn({ isDestroyed: () => true, webContents: other.win.webContents }), { factor: 1.1, percent: 110 });
  assert.equal(other.win.webContents.zoom, 1, "a closed window is left alone");
  assert.equal(saved().zoom, 1);
});
