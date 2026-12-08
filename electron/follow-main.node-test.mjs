import assert from "node:assert/strict";
import test from "node:test";
import { anchorFor } from "./follow-main.mjs";

const display = { x: 0, y: 0, width: 1440, height: 900 };

test("the mascot sits below and right of the cursor, and flips to stay on its display", () => {
  assert.deepEqual(anchorFor({ x: 100, y: 100 }, display), { x: 124, y: 124 });
  assert.deepEqual(anchorFor({ x: 1430, y: 890 }, display), { x: 1350, y: 810 });
  assert.deepEqual(anchorFor({ x: 1500, y: 100 }, { x: 1440, y: 0, width: 1920, height: 1080 }), { x: 1524, y: 124 });
});
