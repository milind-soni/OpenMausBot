import { expect, it } from "vitest";

import { createReadAhead } from "./read-ahead.ts";

/** A clock each step moves on, and the pauses taken. */
function reader() {
  const log: string[] = [];
  let clock = 0;
  const readAhead = createReadAhead({ sliceMs: 25, now: () => clock, pause: async () => { log.push("pause"); } });
  const steps = function* (name: string, ms: readonly number[]) { for (const [index, took] of ms.entries()) { clock += took; log.push(`${name}${index + 1}`); yield; } };
  return { log, readAhead, steps };
}

it("lets others go first whenever a slice is over, and once at the end", async () => {
  const { log, readAhead, steps } = reader();
  await readAhead(steps("a", [10, 10, 10, 40, 1]));
  expect(log).toEqual(["a1", "a2", "a3", "pause", "a4", "pause", "a5", "pause"]);
});

it("takes one caller after another, and each is told when its own is read", async () => {
  const { log, readAhead, steps } = reader();
  const first = readAhead(steps("a", [30, 30])).then(() => log.push("a done"));
  const second = readAhead(steps("b", [30])).then(() => log.push("b done"));
  await Promise.all([first, second]);
  expect(log.filter((line) => line !== "pause")).toEqual(["a1", "a2", "a done", "b1", "b done"]);
});

it("reads no further for a caller who is gone, nor at all when they went before their turn", async () => {
  const { log, readAhead, steps } = reader();
  const over = (after: string) => () => log.includes(after);
  await Promise.all([
    readAhead(steps("a", [30, 30, 30]), over("a2")),
    readAhead(steps("b", [1]), over("a1")),
    readAhead(steps("c", [1]), over("never")),
  ]);
  expect(log.filter((line) => line !== "pause")).toEqual(["a1", "a2", "c1"]);
});

it("leaves a step that fails to the answer, and goes on with the next caller", async () => {
  const { log, readAhead, steps } = reader();
  await readAhead(function* () { log.push("fails"); yield; throw new Error("unreadable"); }());
  await readAhead(steps("b", [1]));
  expect(log).toEqual(["fails", "pause", "b1", "pause"]);
});

it("gives the event loop its turn between slices", async () => {
  let turns = 0, going = true;
  const count = () => { turns++; if (going) setImmediate(count); };
  setImmediate(count);
  let clock = 0;
  await createReadAhead({ sliceMs: 25, now: () => clock })(function* () { for (let step = 0; step < 10; step++) { clock += 25; yield; } }());
  going = false;
  expect(turns).toBeGreaterThanOrEqual(10);
});
