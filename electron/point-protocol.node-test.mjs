import assert from "node:assert/strict";
import test from "node:test";
import { parsePointerLine, pointerCommand, screenPick } from "./point-protocol.mjs";
import { CAPTURE } from "./fixtures/point-capture.mjs";

const line = value => JSON.stringify(value);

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
