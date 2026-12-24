import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { createPointRoute } from "./point-route.mjs";

test("queued voice follows the capture when the main composer declines it", () => {
  const events = [];
  const win = { webContents: Object.assign(new EventEmitter(), { getURL: () => "http://127.0.0.1/", send() {} }), isDestroyed: () => false };
  const route = createPointRoute({ BrowserWindow: { getFocusedWindow: () => win }, origin: () => "http://127.0.0.1", cardOpen: () => false,
    toCard: { capture: () => events.push("capture"), words: () => events.push("words") } });
  try {
    route.capture({}, { id: 1 });
    route.words({ id: 1, said: { text: "move this" } });
    win.webContents.emit("ipc-message", {}, "point:taken", 1, false);
    assert.deepEqual(events, ["capture", "words"]);
  } finally { route.clear(); }
});

test("a recording goes to the window's message box when it takes it, else to the input, and is never asked about again", () => {
  const events = [], sent = [];
  const win = { webContents: Object.assign(new EventEmitter(), { getURL: () => "http://127.0.0.1/", send: (...args) => sent.push(args) }), isDestroyed: () => false };
  const route = createPointRoute({ BrowserWindow: { getFocusedWindow: () => win }, origin: () => "http://127.0.0.1", cardOpen: () => false,
    toCard: { capture: (_event, view, kind) => events.push([kind, view.id]) } });
  try {
    route.capture({}, { id: 1 }, "recording");
    assert.deepEqual(sent[0], ["point:main", "recording", { id: 1 }]);
    win.webContents.emit("ipc-message", {}, "point:taken", 1, true);
    assert.deepEqual(events, []);
    route.capture({}, { id: 2 }, "recording");
    win.webContents.emit("ipc-message", {}, "point:taken", 2, false);
    assert.deepEqual(events, [["recording", 2]]);
  } finally { route.clear(); }
});

test("the paired desktop keeps pictures, words and recordings in its own input even with the chat in front", () => {
  const sent = [], card = [];
  const win = { webContents: Object.assign(new EventEmitter(), { getURL: () => "http://127.0.0.1/", send: kind => sent.push(kind) }) };
  const route = createPointRoute({ BrowserWindow: { getFocusedWindow: () => win }, origin: () => "http://127.0.0.1",
    paired: true, cardOpen: () => false, toCard: { capture: (_, __, kind) => card.push(kind), picture: () => card.push("picture"), words: () => card.push("words") } });
  try {
    route.capture({}, { id: 1 });
    route.picture({ id: 1 });
    route.words({ id: 1 });
    route.capture({}, { id: 2 }, "recording");
    assert.deepEqual(sent, []);
    assert.deepEqual(card, ["capture", "picture", "words", "recording"]);
  } finally { route.clear(); }
});
