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
