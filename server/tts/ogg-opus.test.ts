import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { oggOpusSeconds, opusPacketSamples, writeOggOpus } from "../../shared/ogg-opus.ts";
import { LONG_PACKET, oggSilence, pagePackets, readPages, SILENCE, writePage } from "../testing/ogg-pages.ts";
import { oggOpusFits, oggOpusWav, UnreadableRecording } from "./ogg-opus.ts";

/** 1.2 s at 16 kHz, encoded by Chrome 151 from `sweep` and written by writeOggOpus. */
const CHROME = readFileSync(new URL("../testing/fixtures/chrome-sweep.ogg", import.meta.url));
const SWEEP_SAMPLES = 19_200;
const sweep = (i: number) => 0.4 * Math.sin(2 * Math.PI * (300 * (i / 16_000) + 500 * (i / 16_000) ** 2));
const live = () => new AbortController().signal;
const pcm = (wav: Buffer) => Array.from({ length: (wav.length - 44) / 2 }, (_, i) => wav.readInt16LE(44 + i * 2) / 32_767);
const loudness = (samples: number[]) => Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
const soundPages = (file: Uint8Array) => readPages(file).slice(2);

describe("writing a recording", () => {
  it("decodes to the recording it was made from: as long, in step, and whole at both ends", async () => {
    const heard = pcm(await oggOpusWav(CHROME, 2, live()));
    expect(heard).toHaveLength(SWEEP_SAMPLES);
    const match = (lag: number) => {
      let both = 0, said = 0, got = 0;
      for (let i = 100; i < SWEEP_SAMPLES - 100; i += 1) {
        both += sweep(i) * heard[i + lag]!;
        said += sweep(i) ** 2;
        got += heard[i + lag]! ** 2;
      }
      return both / Math.sqrt(said * got);
    };
    const lags = Array.from({ length: 81 }, (_, i) => i - 40);
    const best = lags.reduce((a, b) => (match(b) > match(a) ? b : a));
    expect(Math.abs(best)).toBeLessThanOrEqual(1);
    expect(match(best)).toBeGreaterThan(0.95);
    expect(loudness(heard.slice(0, 160))).toBeGreaterThan(0.2);
    expect(loudness(heard.slice(-160))).toBeGreaterThan(0.2);
  });

  it("writes the same file again from its packets, each page with its checksum and place", () => {
    const pages = readPages(CHROME);
    expect(Buffer.from(writeOggOpus(soundPages(CHROME).flatMap(pagePackets), { preSkip: 312, samples: SWEEP_SAMPLES * 3, inputRate: 16_000 })!)).toEqual(CHROME);
    expect(Buffer.concat(pages.map((page) => writePage(page)))).toEqual(CHROME);
    expect(pages.map(({ sequence }) => sequence)).toEqual(pages.map((_, i) => i));
    expect(pages.map(({ flags }) => flags)).toEqual([2, ...Array(pages.length - 2).fill(0), 4]);
    expect(Buffer.from(pages[0]!.body).readUInt16LE(10)).toBe(312);
    expect(pages.at(-1)!.position).toBe(312 + SWEEP_SAMPLES * 3);
  });

  it("splits packets that need more than 255 segments over pages, and loses none", () => {
    const packets = Array.from({ length: 40 }, (_, i) => new Uint8Array(20 * 255 + (i % 2)).fill(i).fill(0xf8, 0, 1));
    const file = writeOggOpus(packets, { preSkip: 312, samples: 40 * 960 - 312, inputRate: 16_000 })!;
    const pages = soundPages(file);
    expect(pages.length).toBeGreaterThan(1);
    expect(Math.max(...pages.map(({ lacing }) => lacing.length))).toBeLessThanOrEqual(255);
    expect(pages.flatMap(pagePackets).map((packet) => Buffer.from(packet))).toEqual(packets.map((packet) => Buffer.from(packet)));
    expect(oggOpusSeconds(file)).toBeCloseTo(0.8, 5);
  });

  it("keeps a very short recording and leaves out packets after its end", async () => {
    const file = writeOggOpus(Array(10).fill(SILENCE), { preSkip: 312, samples: 300, inputRate: 16_000 })!;
    expect(soundPages(file).flatMap(pagePackets)).toHaveLength(1);
    expect(pcm(await oggOpusWav(Buffer.from(file), 1, live())).length).toBeGreaterThanOrEqual(100);
  });

  it("writes nothing for an empty recording, packets that fall short, or bytes that are not Opus", () => {
    const shape = { preSkip: 312, inputRate: 16_000 };
    expect(writeOggOpus([], { ...shape, samples: 0 })).toBeNull();
    expect(writeOggOpus([SILENCE], { ...shape, samples: 0 })).toBeNull();
    expect(writeOggOpus([SILENCE], { ...shape, samples: 960 })).toBeNull();
    expect(writeOggOpus([new Uint8Array()], { ...shape, samples: 1 })).toBeNull();
  });
});

describe("measuring a recording", () => {
  const [head, tags] = readPages(oggSilence(1)).map((page) => writePage(page)) as [Buffer, Buffer];
  const sound = (packets: Uint8Array[], page: { flags?: number; serial?: number; position?: number } = {}) =>
    writePage({ sequence: 2, flags: 4, position: 960, lacing: packets.map((packet) => packet.length), body: Buffer.concat(packets), ...page });

  it("reads how long each packet plays", () => {
    const samples = (...bytes: number[]) => opusPacketSamples(Uint8Array.from(bytes));
    expect([samples(0x00), samples(0x18), samples(0x60), samples(0x80), samples(0xf8)]).toEqual([480, 2_880, 480, 120, 960]);
    expect([samples(0xf9), samples(0xfb, 6), samples(...LONG_PACKET)]).toEqual([1_920, 5_760, 5_760]);
    expect([samples(), samples(0xfb), samples(0xfb, 0), samples(0xfb, 7)]).toEqual([0, 0, 0, 0]);
  });

  it("counts the sound in the packets, whatever length the file states", () => {
    const packets = Array<Uint8Array>(250).fill(LONG_PACKET);
    const file = Buffer.concat([head, tags, sound(packets)]);
    expect(file.length).toBeLessThan(1_000);
    expect(oggOpusSeconds(file)).toBe(30);
    expect(oggOpusFits(file, 30)).toBe(true);
    expect(oggOpusFits(file, 29)).toBe(false);
  });

  it("measures a voice note another program made", async () => {
    const note = readFileSync(new URL("../testing/telegram-tone.ogg", import.meta.url));
    expect(oggOpusSeconds(note)).toBe(0.32);
    expect(pcm(await oggOpusWav(note, 1, live())).length).toBeGreaterThan(4_700);
  });

  it("takes a packet carried over to the next page, stereo, and no last-page mark", () => {
    const carried = Buffer.concat([
      head, tags,
      writePage({ sequence: 2, position: 0, lacing: [255], body: Buffer.alloc(255, 0xf8) }),
      writePage({ sequence: 3, position: 960, flags: 1, lacing: [10], body: Buffer.alloc(10, 0xf8) }),
    ]);
    expect(oggOpusSeconds(carried)).toBe(0.02);
    const stereo = readPages(head)[0]!;
    const body = Buffer.from(stereo.body);
    body[9] = 2;
    expect(oggOpusSeconds(Buffer.concat([writePage({ ...stereo, body }), tags, sound([SILENCE])]))).toBe(0.02);
  });

  it("refuses anything but one whole plain stream", () => {
    const whole = Buffer.concat([head, tags, sound([SILENCE])]);
    expect(oggOpusSeconds(whole)).toBe(0.02);
    const flipped = Buffer.from(whole);
    flipped[flipped.length - 1]! ^= 1;
    const surround = readPages(head)[0]!;
    const body = Buffer.from(surround.body);
    body[18] = 1;
    const longHead = Buffer.concat([surround.body, Buffer.from([0])]);
    const refused = {
      nothing: Buffer.alloc(0),
      "no sound": Buffer.concat([head, tags]),
      "a changed byte": flipped,
      "a cut end": whole.subarray(0, -1),
      "bytes after it": Buffer.concat([whole, Buffer.from("x")]),
      "a second stream after it": Buffer.concat([whole, whole]),
      "a second stream inside it": Buffer.concat([head, tags, sound([SILENCE], { flags: 0 }), sound([SILENCE], { serial: 2 })]),
      "an empty packet": Buffer.concat([head, tags, sound([SILENCE, new Uint8Array()])]),
      "a packet with no end": Buffer.concat([head, tags, writePage({ lacing: [255], body: Buffer.alloc(255, 0xf8) })]),
      "more than one Opus stream per packet": Buffer.concat([writePage({ ...surround, body }), tags, sound([SILENCE])]),
      "a header longer than a plain one": Buffer.concat([writePage({ ...surround, lacing: [longHead.length], body: longHead }), tags, sound([SILENCE])]),
      WAV: Buffer.from("RIFF0000WAVEfmt "),
    };
    for (const [what, bytes] of Object.entries(refused)) expect(oggOpusSeconds(bytes), what).toBeUndefined();
  });
});

describe("unpacking a recording", () => {
  it("refuses one over the limit from its packets, and one it cannot read", async () => {
    await expect(oggOpusWav(oggSilence(3), 2, live())).rejects.toThrow(new UnreadableRecording("Voice limit"));
    await expect(oggOpusWav(Buffer.from("OggS"), 2, live())).rejects.toThrow(UnreadableRecording);
  });

  it("stops when the person does", async () => {
    await expect(oggOpusWav(oggSilence(1), 2, AbortSignal.abort())).rejects.toThrow();
  });
});
