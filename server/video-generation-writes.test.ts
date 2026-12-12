import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fault = vi.hoisted(() => ({ maxWrite: Infinity, stopAfter: Infinity, closed: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, open: async (...args: Parameters<typeof fs.open>) => {
    const handle = await fs.open(...args);
    const write = handle.write.bind(handle), close = handle.close.bind(handle);
    let calls = 0;
    handle.write = (async (buffer: Uint8Array, offset = 0, length = buffer.byteLength, position: number | null = null) => {
      if (calls++ >= fault.stopAfter) return { bytesWritten: 0, buffer };
      return write(buffer, offset, Math.min(length, fault.maxWrite), position);
    }) as typeof handle.write;
    handle.close = async () => { await close(); fault.closed += 1; };
    return handle;
  } };
});

import { FAKE_DIRECT_CLIP, fakeDirectVideo } from "./testing/fake-direct-video.ts";
import { createVideoProviders, makeVideo, type VideoOrder } from "./video-generation.ts";

let folder: string;
const signal = new AbortController().signal;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "omb-video-writes-"));
  Object.assign(fault, { maxWrite: Infinity, stopAfter: Infinity, closed: 0 });
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

it.each([1, 7, 101])("saves every streamed clip byte when file writes accept at most %s bytes", async (maxWrite) => {
  fault.maxWrite = maxWrite;
  const first = Buffer.from("clip bytes 🐭".repeat(30));
  const backing = new TextEncoder().encode("ignored" + "second frame".repeat(20) + "ignored");
  const second = backing.subarray(7, backing.length - 7);
  const expected = Buffer.concat([first, second]);
  for (const [provider, url, mime] of [
    ["openrouter", "https://openrouter.ai/api/v1/videos/job/content", "video/mp4"],
    ["xai", "https://vidgen.x.ai/clips/job/video.webm", "video/webm"],
  ] as const) {
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      for (const part of [first, new Uint8Array(), second]) controller.enqueue(part);
      controller.close();
    } });
    const entry = createVideoProviders(async () => new Response(body, { headers: { "content-type": mime } }))[provider];
    const file = join(folder, `${provider}.clip`);
    expect(await entry.download("fixture-key", url, file, signal, 10_000)).toEqual({ mime });
    expect(readFileSync(file)).toEqual(expected);
  }
  expect(fault.closed).toBe(2);
});

const order: VideoOrder = {
  prompt: "an owl lands on a compass", frames: [], references: [],
  settings: { model: "grok-imagine-video-1.5", seconds: 5, resolution: "720p", aspect: "16:9", audio: true, usd: 0.4 },
};

it.each([0, 1])("cleans failed downloads without reordering a paid clip when writes stall after %s calls", async (stopAfter) => {
  Object.assign(fault, { maxWrite: 7, stopAfter });
  const fake = fakeDirectVideo();
  const file = join(folder, "clip.mp4");
  const slept: number[] = [];
  const result = await makeVideo(createVideoProviders(fake.fetch).xai, "fixture-key", order, file, signal, {
    now: () => 0, sleep: async (ms) => { slept.push(ms); expect(existsSync(file)).toBe(false); },
  });
  expect(result).toMatchObject({ kind: "failed", error: expect.stringContaining("made the clip and charged for it"), usd: null });
  expect(existsSync(file)).toBe(false);
  expect(slept).toEqual([5_000, 5_000]);
  expect(fake.requests.filter((request) => request.method === "POST")).toHaveLength(1);
  expect(fake.requests.filter((request) => request.host === "vidgen.x.ai")).toHaveLength(3);
  expect(fault.closed).toBe(3);
});

it("retries only the download after a stalled write and saves the complete clip", async () => {
  Object.assign(fault, { maxWrite: 7, stopAfter: 1 });
  const fake = fakeDirectVideo();
  const file = join(folder, "clip.mp4");
  const slept: number[] = [];
  expect(await makeVideo(createVideoProviders(fake.fetch).xai, "fixture-key", order, file, signal, {
    now: () => 0, sleep: async (ms) => {
      slept.push(ms);
      expect(existsSync(file)).toBe(false);
      fault.stopAfter = Infinity;
    },
  })).toEqual({ kind: "made", mime: "video/mp4", usd: null });
  expect(readFileSync(file)).toEqual(FAKE_DIRECT_CLIP);
  expect(slept).toEqual([5_000]);
  expect(fake.requests.filter((request) => request.method === "POST")).toHaveLength(1);
  expect(fake.requests.filter((request) => request.host === "vidgen.x.ai")).toHaveLength(2);
  expect(fault.closed).toBe(2);
});
