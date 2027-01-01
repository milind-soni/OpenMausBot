import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { decode } from "jpeg-js";
import { afterEach, expect, it, vi } from "vitest";

const drawers = vi.hoisted(() => [] as import("node:child_process").ChildProcess[]);
const spawnHook = vi.hoisted(() => ({ current: null as (() => never) | null }));
vi.mock("node:child_process", async (load) => {
  const real = await load<typeof import("node:child_process")>();
  return { ...real, spawn: (command: string, args: string[], options: import("node:child_process").SpawnOptions) => { if (spawnHook.current) return spawnHook.current(); const drawer = real.spawn(command, args, options); drawers.push(drawer); return drawer; } };
});
import { noise, testPng } from "../testing/test-pictures.ts";
import { SmallPictures } from "./small-pictures.ts";

const made: SmallPictures[] = [];
const pictures = (sendOriginalAfterMs?: number, jobMaxMs?: number) => { const one = new SmallPictures(sendOriginalAfterMs, jobMaxMs); made.push(one); return one; };
const copy = (from: SmallPictures, bytes: Buffer, side: 288 | 768 = 288) => from.of(bytes.length, async () => bytes, side);
const photo = (tint: number) => testPng(700, 500, (x, y) => [noise(x, y) + tint, noise(y, x), 90]);
afterEach(async () => { spawnHook.current = null; await Promise.all(made.splice(0).map((one) => one.close())); drawers.length = 0; });

it("draws each size once, in one process, however many ask and whenever", async () => {
  const small = pictures(60_000), bytes = photo(10);
  const answers = await Promise.all([copy(small, bytes), copy(small, Buffer.from(bytes)), copy(small, photo(80))]);
  expect(answers.map((one) => { const { width, height } = decode(one!); return [width, height]; })).toEqual([[403, 288], [403, 288], [403, 288]]);
  expect(answers[1]).toBe(answers[0]);
  expect(answers[2]!.equals(answers[0]!)).toBe(false);
  expect(await copy(small, bytes)).toBe(answers[0]);
  expect(drawers.length).toBe(1);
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

it("starts no process for what is light already or no picture it can shrink", async () => {
  const small = pictures();
  expect(await copy(small, testPng(100, 100, () => [1, 2, 3]))).toBeNull();
  expect(await copy(small, Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(900_000)]))).toBeNull();
  expect(drawers.length).toBe(0);
});

it("a drawing process that dies costs only its own picture: the next is drawn in a new one", async () => {
  const small = pictures(60_000);
  const lost = copy(small, photo(10)), next = copy(small, photo(20));
  await vi.waitFor(() => expect(drawers.length).toBe(1));
  drawers[0]!.kill("SIGKILL");
  expect(await lost).toBeNull();
  expect(await next).not.toBeNull();
  expect(drawers.length).toBe(2);
});

it("a picture that takes too long to draw is given up, and its process is gone", async () => {
  const small = pictures(60_000, 1);
  expect(await copy(small, photo(10))).toBeNull();
  await vi.waitFor(() => expect(drawers[0]!.signalCode ?? drawers[0]!.exitCode).not.toBeNull());
});

it.skipIf(process.platform === "win32")("a drawing process too busy to notice does not outlive the server", async () => {
  const server = `
    const { smallPictures } = await import(${JSON.stringify(new URL("./small-pictures.ts", import.meta.url).href)});
    const { noise, testPng } = await import(${JSON.stringify(new URL("../testing/test-pictures.ts", import.meta.url).href)});
    const bytes = testPng(700, 500, (x, y) => [noise(x, y), noise(y, x), 90]);
    void smallPictures.of(bytes.length, async () => bytes, 288);
    while (!smallPictures.drawer) await new Promise((next) => setImmediate(next));
    process.kill(smallPictures.drawer.pid, "SIGSTOP");
    process.stdout.write(String(smallPictures.drawer.pid), () => process.exit());`;
  const pid = Number(execFileSync(process.execPath, ["--input-type=module", "-e", server], { encoding: "utf8", timeout: 20_000 }));
  expect(pid).toBeGreaterThan(1);
  try {
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5_000, interval: 50 });
  } finally {
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  }
});

it("the drawing process gets none of the server's environment", async () => {
  vi.stubEnv("OMB_TEST_SECRET", "secret");
  const small = pictures(60_000);
  await copy(small, photo(10));
  expect(drawers[0]!.spawnargs.join(" ")).not.toContain("secret");
  if (process.platform === "linux") expect(readFileSync(`/proc/${drawers[0]!.pid}/environ`, "utf8")).not.toContain("secret");
  vi.unstubAllEnvs();
});

it("closing answers whoever still waits", async () => {
  const small = pictures(60_000);
  const waiting = [copy(small, photo(10)), copy(small, photo(20))];
  await vi.waitFor(() => expect(drawers.length).toBe(1));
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

it("does not cache null or retry spawning per queued picture when spawn throws", async () => {
  const small = pictures(60_000), first = photo(10), second = photo(20), third = photo(30);
  const p1 = copy(small, first), p2 = copy(small, second), p3 = copy(small, third);
  await vi.waitFor(() => expect(drawers.length).toBe(1));
  let calls = 0;
  spawnHook.current = () => { calls += 1; throw new Error("spawn EAGAIN"); };
  drawers[0]!.kill("SIGKILL");
  expect(await Promise.all([p1, p2, p3])).toEqual([null, null, null]);
  expect(calls).toBe(1);
  spawnHook.current = null;
  expect(await copy(small, second)).not.toBeNull();
  expect(await copy(small, third)).not.toBeNull();
});
