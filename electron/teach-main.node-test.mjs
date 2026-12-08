import assert from "node:assert/strict";
import test from "node:test";
import { difference, MAX_STEPS, notchBounds, spread } from "./teach-main.mjs";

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
