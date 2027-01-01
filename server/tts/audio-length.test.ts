import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { MPEG1_HEADER, mp3Bytes, mpegFrames, wavBytes } from "../testing/audio-fixtures.ts";
import { AUDIO_FORMATS, audioSeconds, joinMp3, mp3Seconds } from "./audio-length.ts";

const MP3 = AUDIO_FORMATS["audio/mpeg"]!;
const WAV = AUDIO_FORMATS["audio/wav"]!;
const NO_FFPROBE = "omb-no-such-ffprobe";

/** MPEG 2 Layer III, 48 kb/s, 24 kHz, mono: 144 bytes and 576 samples a frame. */
const MPEG2_MONO = [0xff, 0xf3, 0x64, 0xc0];

describe("an MP3's length from its frames", () => {
  it("counts every MPEG 1 and MPEG 2 Layer III frame", () => {
    expect(mp3Seconds(mp3Bytes(100))).toBeCloseTo((100 * 1152) / 44100, 6);
    expect(mp3Seconds(mpegFrames(MPEG2_MONO, 144, 50))).toBeCloseTo(1.2, 6);
  });

  it("skips an ID3v2 tag and leaves out a Xing or Info header frame, as decoders do", () => {
    const tag = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0x01, 0x00]), Buffer.alloc(128)]);
    const info = mpegFrames(MPEG1_HEADER, 417, 1);
    info.write("Info", 4 + 32, "latin1");
    expect(mp3Seconds(Buffer.concat([tag, info, mp3Bytes(100)]))).toBeCloseTo((100 * 1152) / 44100, 6);
  });

  it("does not count a cut-off last frame, and reads nothing that is not MP3", () => {
    expect(mp3Seconds(Buffer.concat([mp3Bytes(10), mp3Bytes(1).subarray(0, 200)]))).toBeCloseTo((10 * 1152) / 44100, 6);
    expect(mp3Seconds(wavBytes(1))).toBeUndefined();
    expect(mp3Seconds(Buffer.alloc(0))).toBeUndefined();
  });
});

describe("joining MP3 clips", () => {
  it("leaves out each clip's own tag and Info frame, so the whole has the clips' total length", () => {
    const tag = Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]);
    const info = mpegFrames(MPEG1_HEADER, 417, 1);
    info.write("Info", 4 + 32, "latin1");
    const clip = Buffer.concat([tag, info, mp3Bytes(10)]);
    expect(Buffer.from(joinMp3([clip, clip]))).toEqual(mp3Bytes(20));
    expect(Buffer.from(joinMp3([Buffer.concat([clip, clip, clip])]))).toEqual(mp3Bytes(30));
    expect(mp3Seconds(joinMp3([Buffer.concat([clip, clip])]))).toBeCloseTo((20 * 1152) / 44_100, 6);
  });

  it("keeps bytes it cannot read as frames", () => {
    const cut = Buffer.concat([mp3Bytes(2), mp3Bytes(1).subarray(0, 200)]);
    expect(Buffer.from(joinMp3([cut]))).toEqual(cut);
    for (const unread of [Buffer.from("ID3"), Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0x7f, 0x7f, 0x7f, 0x7f]), mp3Bytes(2)])]) {
      expect(Buffer.from(joinMp3([unread]))).toEqual(unread);
    }
  });
});

describe("an audio file's length", () => {
  const scratch = () => mkdtempSync(join(tmpdir(), "omb-audio-length-"));

  it("decodes the header when ffprobe cannot run", async () => {
    const dir = scratch();
    writeFileSync(join(dir, "a.wav"), wavBytes(1.5));
    expect(await audioSeconds(join(dir, "a.wav"), wavBytes(1.5), WAV, NO_FFPROBE)).toBe(1.5);
    expect(await audioSeconds(join(dir, "b.mp3"), mp3Bytes(100), MP3, NO_FFPROBE)).toBeCloseTo((100 * 1152) / 44100, 6);
    expect(await audioSeconds(join(dir, "c.wav"), Buffer.from("RIFF"), WAV, NO_FFPROBE)).toBeUndefined();
  });

  const hasFfmpeg = (() => {
    try {
      execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
      execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();

  // A real encoder's output. ffprobe trims an MP3's encoder delay and padding by its LAME tag; frame counting keeps them.
  it.skipIf(!hasFfmpeg)("agrees with ffprobe on audio ffmpeg encoded, to within an MP3's encoder padding", async () => {
    const dir = scratch();
    for (const [name, format, codec] of [["tone.mp3", MP3, ["-c:a", "libmp3lame", "-b:a", "64k"]], ["tone.wav", WAV, ["-c:a", "pcm_s16le"]]] as const) {
      const path = join(dir, name);
      const made = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=24000:duration=2.5", ...codec, "-y", path]);
      expect(made.status, made.stderr?.toString()).toBe(0);
      const bytes = readFileSync(path);
      const probed = await audioSeconds(path, bytes, format);
      expect(probed).toBeCloseTo(2.5, 3);
      const decoded = format.decodedSeconds(bytes)!;
      expect(decoded).toBeGreaterThanOrEqual(probed! - 0.001);
      expect(decoded - probed!).toBeLessThan(0.1);
    }
  });
});
