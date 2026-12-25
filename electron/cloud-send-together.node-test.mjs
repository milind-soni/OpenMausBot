import assert from "node:assert/strict";
import test from "node:test";

import { AT_ONCE, BYTES_AT_ONCE, together } from "./cloud-send-together.mjs";

const turn = () => new Promise((resolve) => setImmediate(resolve));

test("starts in order, never more than the most at once or than the bytes at once; a bigger one goes alone", async () => {
  const sizes = [...Array(8).fill(10), 0, 0, BYTES_AT_ONCE * 4, 0, 10, BYTES_AT_ONCE / 2, BYTES_AT_ONCE / 2, 10, 10];
  const started = [], underWay = new Set(), beside = new Map();
  let most = 0;
  await together(sizes.map((size, at) => ({ size, at })), (item) => item.size, async (item) => {
    started.push(item.at);
    underWay.add(item);
    most = Math.max(most, underWay.size);
    assert.ok(underWay.size === 1 || ![...underWay].some((other) => other.size >= BYTES_AT_ONCE), "a big one is alone, also beside an empty one");
    assert.ok(underWay.size === 1 || [...underWay].reduce((sum, other) => sum + other.size, 0) <= BYTES_AT_ONCE);
    await turn();
    beside.set(item.at, underWay.size - 1);
    underWay.delete(item);
  });
  assert.deepEqual(started, sizes.map((_, at) => at));
  assert.equal(most, AT_ONCE);
  assert.equal(beside.get(10), 0, "the big one");
});

test("once one throws no more start, and its error comes only when those under way have ended", async () => {
  const ended = [];
  await assert.rejects(together(Array.from({ length: 20 }, (_, i) => i), () => 1, async (item) => {
    if (item === 1) throw new Error("no answer");
    await turn();
    await turn();
    ended.push(item);
  }), /no answer/u);
  assert.deepEqual(ended, [0, 2, 3]);
  await together([], () => 1, async () => assert.fail("nothing to do"));
});
