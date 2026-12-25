import { decode } from "jpeg-js";
import { afterEach, expect, it, vi } from "vitest";

const starts = vi.hoisted(() => ({ count: 0 }));
vi.mock("node:worker_threads", async (load) => {
  const real = await load<typeof import("node:worker_threads")>();
  return { ...real, Worker: class extends real.Worker { constructor(...args: ConstructorParameters<typeof real.Worker>) { super(...args); starts.count += 1; } } };
});
import { noise, testPng } from "../testing/test-pictures.ts";
import { SmallPictures } from "./small-pictures.ts";

const made: SmallPictures[] = [];
const pictures = (sendOriginalAfterMs?: number) => { const one = new SmallPictures(sendOriginalAfterMs); made.push(one); return one; };
const photo = (tint: number) => testPng(700, 500, (x, y) => [noise(x, y) + tint, noise(y, x), 90]);
afterEach(async () => { starts.count = 0; await Promise.all(made.splice(0).map((one) => one.close())); });

it("draws each size once, in one thread, however many ask and whenever", async () => {
  const small = pictures(60_000), bytes = photo(10);
  const answers = await Promise.all([small.of(bytes, 288), small.of(Buffer.from(bytes), 288), small.of(photo(80), 288)]);
  expect(answers.map((one) => { const { width, height } = decode(one!); return [width, height]; })).toEqual([[403, 288], [403, 288], [403, 288]]);
  expect(answers[1]).toBe(answers[0]);
  expect(answers[2]!.equals(answers[0]!)).toBe(false);
  expect(await small.of(bytes, 288)).toBe(answers[0]);
  expect(starts.count).toBe(1);
});

it("a file changed under the same name never gets the old copy", async () => {
  const small = pictures(60_000);
  const before = await small.of(photo(10), 288), after = await small.of(photo(120), 288);
  expect(decode(after!).data[0]! - decode(before!).data[0]!).toBeGreaterThan(60);
});

it("answers with the picture itself when a copy takes too long, and has the copy the next time", async () => {
  const small = pictures(0), bytes = photo(10);
  expect(await small.of(bytes, 288)).toBeNull();
  await vi.waitFor(async () => expect(await small.of(bytes, 288)).not.toBeNull(), { timeout: 20_000, interval: 50 });
});

it("starts no thread for what is light already or no picture it can shrink", async () => {
  const small = pictures();
  expect(await small.of(testPng(100, 100, () => [1, 2, 3]), 288)).toBeNull();
  expect(await small.of(Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(900_000)]), 288)).toBeNull();
  expect(starts.count).toBe(0);
});

it("closing answers whoever still waits", async () => {
  const small = pictures(60_000);
  const waiting = [small.of(photo(10), 288), small.of(photo(20), 288)];
  await small.close();
  expect(await Promise.all(waiting)).toEqual([null, null]);
});

it("holds no more than 64 MB of waiting pictures: the rest go out as they are at once", async () => {
  const small = pictures(60_000);
  const heavy = (tint: number) => Buffer.concat([photo(tint), Buffer.alloc(22 * 1024 * 1024)]);
  const [, second, third, fourth] = [10, 20, 30, 40].map((tint) => small.of(heavy(tint), 288));
  const sentAtOnce = Symbol();
  expect(await Promise.race([second, third, new Promise((later) => setTimeout(later, 0, sentAtOnce))])).toBe(sentAtOnce);
  expect(await fourth).toBeNull();
});
