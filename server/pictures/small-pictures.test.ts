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
const copy = (from: SmallPictures, bytes: Buffer, side: 288 | 768 = 288) => from.of(bytes.length, async () => bytes, side);
const photo = (tint: number) => testPng(700, 500, (x, y) => [noise(x, y) + tint, noise(y, x), 90]);
afterEach(async () => { starts.count = 0; await Promise.all(made.splice(0).map((one) => one.close())); });

it("draws each size once, in one thread, however many ask and whenever", async () => {
  const small = pictures(60_000), bytes = photo(10);
  const answers = await Promise.all([copy(small, bytes), copy(small, Buffer.from(bytes)), copy(small, photo(80))]);
  expect(answers.map((one) => { const { width, height } = decode(one!); return [width, height]; })).toEqual([[403, 288], [403, 288], [403, 288]]);
  expect(answers[1]).toBe(answers[0]);
  expect(answers[2]!.equals(answers[0]!)).toBe(false);
  expect(await copy(small, bytes)).toBe(answers[0]);
  expect(starts.count).toBe(1);
});

it("a file changed under the same name never gets the old copy", async () => {
  const small = pictures(60_000);
  const before = await copy(small, photo(10)), after = await copy(small, photo(120));
  expect(decode(after!).data[0]! - decode(before!).data[0]!).toBeGreaterThan(60);
});

it("answers with the picture itself when a copy takes too long, and has the copy the next time", async () => {
  const small = pictures(0), bytes = photo(10);
  expect(await copy(small, bytes)).toBeNull();
  await vi.waitFor(async () => expect(await copy(small, bytes)).not.toBeNull(), { timeout: 20_000, interval: 50 });
});

it("starts no thread for what is light already or no picture it can shrink", async () => {
  const small = pictures();
  expect(await copy(small, testPng(100, 100, () => [1, 2, 3]))).toBeNull();
  expect(await copy(small, Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(900_000)]))).toBeNull();
  expect(starts.count).toBe(0);
});

it("closing answers whoever still waits", async () => {
  const small = pictures(60_000);
  const waiting = [copy(small, photo(10)), copy(small, photo(20))];
  await vi.waitFor(() => expect(starts.count).toBe(1));
  await small.close();
  expect(await Promise.all(waiting)).toEqual([null, null]);
});

it("holds no more than 64 MB of pictures: the rest go out as they are, without being read", async () => {
  const small = pictures(60_000), size = 22 * 1024 * 1024;
  let reads = 0;
  const heavy = (tint: number) => small.of(size, async () => { reads += 1; return Buffer.concat([photo(tint), Buffer.alloc(size)]); }, 288);
  const held = [heavy(10), heavy(20)];
  expect(await heavy(30)).toBeNull();
  expect(reads).toBe(2);
  expect((await Promise.all(held)).map((one) => one !== null)).toEqual([true, true]);
  expect(await heavy(30)).not.toBeNull();
});
