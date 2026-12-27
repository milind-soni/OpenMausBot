import { afterEach, expect, it, vi } from "vitest";
import { oggOpusSeconds } from "../../shared/ogg-opus";
import { encodeOggOpus } from "./opus-recording";

const RATE = 16_000;
type Chunk = { byteLength: number; copyTo(to: Uint8Array): void };
let closed = 0;
let encoded = 0;

/** Answers one 20 ms packet for each 20 ms it was given, as Chrome does. */
function stubEncoder({ supported = true, flush, packets }: { supported?: boolean; flush?: () => Promise<void>; packets?: number } = {}) {
  closed = 0;
  encoded = 0;
  vi.stubGlobal("AudioData", class {
    constructor(readonly init: { numberOfFrames: number; timestamp: number }) {}
    close() {}
  });
  vi.stubGlobal("AudioEncoder", class {
    static isConfigSupported = async () => ({ supported });
    state = "configured";
    constructor(readonly handlers: { output(chunk: Chunk): void }) {}
    configure() {}
    encode(audio: { init: { numberOfFrames: number } }) { encoded += audio.init.numberOfFrames; }
    async flush() {
      await flush?.();
      const count = packets ?? Math.ceil(encoded / (RATE / 50));
      for (let i = 0; i < count; i += 1) this.handlers.output({ byteLength: 1, copyTo: (to) => to.set([0xf8]) });
    }
    close() { this.state = "closed"; closed += 1; }
  });
}

const second = () => Array.from({ length: 16 }, () => new Float32Array(1_000).fill(0.1));
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it("covers the whole recording and the encoder's look-ahead, then closes the encoder", async () => {
  stubEncoder();
  const file = await encodeOggOpus(second(), RATE);
  expect(oggOpusSeconds(file!)).toBeCloseTo(1.02, 5);
  expect(closed).toBe(1);
});

it.each([
  ["has no encoder", () => {}],
  ["cannot encode Opus", () => stubEncoder({ supported: false })],
  ["fails", () => stubEncoder({ flush: async () => { throw new Error("EncodingError"); } })],
  ["gives nothing", () => stubEncoder({ packets: 0 })],
  ["gives less than was recorded", () => stubEncoder({ packets: 10 })],
])("gives null when the browser %s", async (_what, stub) => {
  stub();
  expect(await encodeOggOpus(second(), RATE)).toBeNull();
});

it("gives null for an empty recording", async () => {
  stubEncoder();
  expect(await encodeOggOpus([], RATE)).toBeNull();
});

it("gives up on an encoder that never finishes", async () => {
  vi.useFakeTimers();
  stubEncoder({ flush: () => new Promise(() => {}) });
  const encoding = encodeOggOpus(second(), RATE);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await encoding).toBeNull();
  expect(closed).toBe(1);
});
