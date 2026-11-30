import { describe, expect, it } from "vitest";
import { withLeadIn } from "./lead-in";

const RATE = 16000;
const LEAD = (RATE * 400) / 1000;

function wav(samples: number[], dataSize = samples.length * 2, riffSize = 36 + dataSize): Blob {
  const out = new Uint8Array(44 + samples.length * 2);
  const v = new DataView(out.buffer);
  const text = (at: number, s: string) => out.set(Array.from(s, (c) => c.charCodeAt(0)), at);
  text(0, "RIFF");
  v.setUint32(4, riffSize, true);
  text(8, "WAVEfmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, RATE, true);
  v.setUint32(28, RATE * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  text(36, "data");
  v.setUint32(40, dataSize, true);
  samples.forEach((s, i) => v.setInt16(44 + i * 2, s, true));
  return new Blob([out], { type: "audio/wav" });
}

async function read(blob: Blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const v = new DataView(bytes.buffer);
  const samples = Array.from({ length: (bytes.length - 44) / 2 }, (_, i) => v.getInt16(44 + i * 2, true));
  return { samples, riff: v.getUint32(4, true), data: v.getUint32(40, true), length: bytes.length };
}

describe("withLeadIn", () => {
  it("puts silence before speech that starts at once", async () => {
    const out = await read(await withLeadIn(wav([1000, -1000, 1000])));
    expect(out.samples.slice(-3)).toEqual([1000, -1000, 1000]);
    expect(out.samples.length).toBe(3 + LEAD);
    expect(out.samples.slice(0, -3).every((s) => s === 0)).toBe(true);
    expect(out.riff).toBe(out.length - 8);
    expect(out.data).toBe(out.samples.length * 2);
  });

  it("keeps a clip that already starts with enough silence", async () => {
    const blob = wav([...Array.from({ length: LEAD }, () => 0), 1000]);
    expect(await withLeadIn(blob)).toBe(blob);
  });

  it("tops up a short silence to the full lead-in", async () => {
    const out = await read(await withLeadIn(wav([0, 0, 0, 0, 1000])));
    expect(out.samples.length).toBe(LEAD + 1);
    expect(out.samples.at(-1)).toBe(1000);
  });

  it("pads a streamed WAV whose data size is unknown", async () => {
    const out = await read(await withLeadIn(wav([1000, 1000], 0xffffffff)));
    expect(out.samples.length).toBe(2 + LEAD);
    expect(out.data).toBe(out.samples.length * 2);
  });

  it("pads a streamed WAV whose RIFF and data sizes are both unknown, keeping every speech sample", async () => {
    const speech = Array.from({ length: 50 }, (_, i) => (i % 2 ? 1200 : -1200));
    const out = await read(await withLeadIn(wav(speech, 0xffffffff, 0xffffffff)));
    expect(out.samples.slice(LEAD)).toEqual(speech);
    expect(out.samples.slice(0, LEAD).every((s) => s === 0)).toBe(true);
    expect(out.riff).toBe(out.length - 8);
    expect(out.data).toBe(out.length - 44);
  });

  it("gives a streamed WAV real sizes even when it already starts with enough silence", async () => {
    const speech = [...Array(LEAD).fill(0), 1000, -1000];
    const out = await read(await withLeadIn(wav(speech, 0xffffffff, 0xffffffff)));
    expect(out.samples).toEqual(speech);
    expect(out.riff).toBe(out.length - 8);
    expect(out.data).toBe(out.length - 44);
  });

  it("leaves other formats alone", async () => {
    const blob = new Blob([new Uint8Array([0xff, 0xfb, 0x90, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9])], { type: "audio/mpeg" });
    expect(await withLeadIn(blob)).toBe(blob);
  });
});
