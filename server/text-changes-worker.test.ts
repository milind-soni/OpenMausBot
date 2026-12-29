import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { __forgetLastComparisonForTests, compareInWorker } from "./text-changes-worker.ts";

const original = "Mara walked into the bar at noon. The rain had not stopped.";
const edited = "Mara ran into the bar at midnight. The rain had not stopped.";
const lifetime = 5 * 60_000;

beforeEach(() => {
  __forgetLastComparisonForTests();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  __forgetLastComparisonForTests();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("releases the cached result on its timer even when no new request arrives", async () => {
  const posted = vi.spyOn(Worker.prototype, "postMessage");
  const first = await compareInWorker(original, edited);
  expect(first).toHaveProperty("list");
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(lifetime - 1);
  const page = await compareInWorker(original, edited);
  expect("list" in page && "list" in first && page.list === first.list).toBe(true);
  expect(posted).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1);
  expect(vi.getTimerCount()).toBe(0);
  const again = await compareInWorker(original, edited);
  expect(again).toEqual(first);
  expect("list" in again && "list" in first && again.list === first.list).toBe(false);
  expect(posted).toHaveBeenCalledTimes(2);
});

it("gives a replacement its own full lifetime without an older expiry clearing it", async () => {
  await compareInWorker(original, edited);
  vi.advanceTimersByTime(lifetime - 1_000);
  const second = await compareInWorker(original, "Tom stayed home. Nobody arrived.");
  expect(second).toHaveProperty("list");
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(1_000);
  const cached = await compareInWorker(original, "Tom stayed home. Nobody arrived.");
  expect("list" in cached && "list" in second && cached.list === second.list).toBe(true);
  vi.advanceTimersByTime(lifetime - 1_000);
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps the one-comparison bound and clears expiry when explicitly discarded", async () => {
  const pending = compareInWorker(original, edited);
  expect(await compareInWorker("another", "comparison")).toEqual({ reason: "busy" });
  await pending;
  __forgetLastComparisonForTests();
  expect(vi.getTimerCount()).toBe(0);
  expect(await compareInWorker(original, edited)).toHaveProperty("list");
});

it("distinguishes documents with embedded nulls at different boundaries", async () => {
  const posted = vi.spyOn(Worker.prototype, "postMessage");
  await compareInWorker("Alpha.\0Beta.", "Gamma.");
  const second = await compareInWorker("Alpha.", "Beta.\0Gamma.");
  expect(posted).toHaveBeenCalledTimes(2);
  __forgetLastComparisonForTests();
  expect(second).toEqual(await compareInWorker("Alpha.", "Beta.\0Gamma."));
});
