import assert from "node:assert/strict";
import test from "node:test";
import { difference, joinNarration, MAX_STEPS, notchBounds, parseStatus, pickSteps, spread, statusPath } from "./teach-main.mjs";

test("ten steps spread over a long recording keep its first and last", () => {
  const frames = Array.from({ length: 37 }, (_, i) => i);
  const picked = spread(frames);
  assert.equal(picked.length, MAX_STEPS);
  assert.equal(picked[0], 0);
  assert.equal(picked.at(-1), 36);
  assert.deepEqual(spread([1, 2, 3]), [1, 2, 3]);
});

test("a frame is a new step only when the screen changed", () => {
  const still = new Uint8Array([10, 10, 10, 255, 20, 20, 20, 255]);
  assert.equal(difference(still, still), 0);
  assert.equal(difference(still, null), 255);
  assert.equal(difference(still, new Uint8Array([40, 10, 10, 255, 20, 20, 20, 255])), 5);
});

test("the notch bar spans the menu bar at the top middle of the display", () => {
  assert.deepEqual(notchBounds({ bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 38, width: 1512, height: 944 } }), { x: 536, y: 0, width: 440, height: 38 });
  assert.equal(notchBounds({ bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 0, width: 1512, height: 982 } }).height, 32);
});

test("every marked step stays, the rest fill what room is left, and the order holds", () => {
  const steps = Array.from({ length: 30 }, (_, i) => ({ i, marked: i === 5 || i === 17 }));
  const picked = pickSteps(steps);
  assert.equal(picked.length, MAX_STEPS);
  assert.ok(picked.some(step => step.i === 5) && picked.some(step => step.i === 17));
  assert.deepEqual(picked.map(step => step.i), picked.map(step => step.i).sort((a, b) => a - b));
  const allMarked = Array.from({ length: 14 }, (_, i) => ({ i, marked: true }));
  assert.deepEqual(pickSteps(allMarked).map(step => step.i), spread(allMarked).map(step => step.i));
});

test("narration joins each helper run's last words", () => {
  assert.equal(joinNarration(["open the report", "  ", " then export it "]), "open the report then export it");
  assert.equal(joinNarration([]), "");
});

test("the notch takes only a status it knows, and puts it in the page's address", () => {
  assert.equal(parseStatus({ kind: "sleeping", botId: "b", threadId: "t" }), null);
  assert.equal(parseStatus({ kind: "working", botId: "", threadId: "t" }), null);
  assert.equal(parseStatus(null), null);
  const done = parseStatus({ kind: "done", botId: "b", threadId: "t", more: 250, preview: "x".repeat(300) });
  assert.equal(done.more, 99);
  assert.equal(done.preview.length, 160);
  assert.equal(parseStatus({ kind: "working", botId: "b", threadId: "t", preview: "kept only when done" }).preview, "");
  assert.equal(statusPath({ kind: "needs-you", botId: "b 1", threadId: "t", more: 2, preview: "" }), "/teach?bot=b+1&status=needs-you&more=2");
});
