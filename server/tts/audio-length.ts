import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { readWav } from "./deepseek.ts";

const run = promisify(execFile);
const LAYER3_KBPS = {
  mpeg1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  mpeg2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
/** By the header's version bits: 0 is MPEG 2.5, 2 is MPEG 2, 3 is MPEG 1. */
const SAMPLE_RATES: Readonly<Record<number, readonly number[]>> = { 0: [11025, 12000, 8000], 2: [22050, 24000, 16000], 3: [44100, 48000, 32000] };

/** Bytes of the ID3v2 tag at `at`, 0 when there is none. */
const id3Size = (bytes: Uint8Array, at = 0): number => bytes.length >= at + 10 && bytes[at] === 0x49 && bytes[at + 1] === 0x44 && bytes[at + 2] === 0x33
  ? 10 + (((bytes[at + 6]! & 0x7f) << 21) | ((bytes[at + 7]! & 0x7f) << 14) | ((bytes[at + 8]! & 0x7f) << 7) | (bytes[at + 9]! & 0x7f)) + (bytes[at + 5]! & 0x10 ? 10 : 0)
  : 0;

function frameAt(bytes: Uint8Array, at: number): { size: number; seconds: number; info: boolean } | undefined {
  if (at + 4 > bytes.length || bytes[at] !== 0xff || (bytes[at + 1]! & 0xe0) !== 0xe0) return undefined;
  const version = (bytes[at + 1]! >> 3) & 3;
  const kbps = (version === 3 ? LAYER3_KBPS.mpeg1 : LAYER3_KBPS.mpeg2)[bytes[at + 2]! >> 4];
  const hz = SAMPLE_RATES[version]?.[(bytes[at + 2]! >> 2) & 3];
  if (((bytes[at + 1]! >> 1) & 3) !== 1 || !kbps || !hz) return undefined;
  const samples = version === 3 ? 1152 : 576;
  const size = Math.floor((samples / 8) * kbps * 1000 / hz) + ((bytes[at + 2]! >> 1) & 1);
  if (at + size > bytes.length) return undefined;
  const mono = bytes[at + 3]! >> 6 === 3;
  const tag = at + 4 + (version === 3 ? (mono ? 17 : 32) : (mono ? 9 : 17));
  const header = String.fromCharCode(...bytes.subarray(tag, tag + 4));
  return { size, seconds: samples / hz, info: header === "Xing" || header === "Info" };
}

/** Seconds of MPEG Layer III audio, frame by frame after any ID3v2 tag, leaving out a Xing or Info header frame as
 * decoders do; undefined when the bytes do not start with such audio.
 * shortcut: the encoder's delay and padding (tens of milliseconds) are counted, which ffprobe trims by the LAME tag;
 * read that tag if a caller ever needs the length without ffprobe to better than a frame or two. */
export function mp3Seconds(bytes: Uint8Array): number | undefined {
  let at = id3Size(bytes);
  let seconds = 0;
  for (let first = true, frame = frameAt(bytes, at); frame; frame = frameAt(bytes, at), first = false) {
    if (!first || !frame.info) seconds += frame.seconds;
    at += frame.size;
  }
  return seconds > 0 ? seconds : undefined;
}

/** The clip without any ID3v2 tag or Xing or Info frame, wherever it stands. */
function audioOnly(clip: Uint8Array): Uint8Array[] {
  const kept: Uint8Array[] = [];
  let from = 0;
  let at = 0;
  for (;;) {
    const tag = id3Size(clip, at);
    const frame = tag ? undefined : frameAt(clip, at);
    if (!tag && !frame) break;
    const end = at + (tag || frame!.size);
    if (end > clip.length) break;
    if (tag || frame!.info) {
      if (at > from) kept.push(clip.subarray(from, at));
      from = end;
    }
    at = end;
  }
  return [...kept, clip.subarray(from)];
}

/** One MP3 from several, or from one that is itself several glued together. Each part's own tag and Xing or Info frame
 * is left out: it describes that part alone, and a reader that walks the frames stops at it. */
export const joinMp3 = (clips: readonly Uint8Array[]): Uint8Array => Buffer.concat(clips.flatMap(audioOnly));

export interface AudioFormat {
  extension: ".mp3" | ".wav";
  /** ffprobe's demuxer name. */
  demuxer: "mp3" | "wav";
  decodedSeconds: (bytes: Uint8Array) => number | undefined;
}

const MP3: AudioFormat = { extension: ".mp3", demuxer: "mp3", decodedSeconds: mp3Seconds };
const WAV: AudioFormat = { extension: ".wav", demuxer: "wav", decodedSeconds: (bytes) => readWav(bytes)?.seconds };

/** The audio types the voice providers return, by MIME type. */
export const AUDIO_FORMATS: Readonly<Record<string, AudioFormat>> = {
  "audio/mpeg": MP3, "audio/mp3": MP3, "audio/wav": WAV, "audio/x-wav": WAV, "audio/wave": WAV,
};

/** Seconds of the audio file at `path` by ffprobe when it runs, else by decoding `bytes`, the same audio, as `format`. */
export async function audioSeconds(path: string, bytes: Uint8Array, format: AudioFormat, ffprobe = "ffprobe"): Promise<number | undefined> {
  try {
    // Security: the demuxer is named, so ffprobe never picks a reader (a playlist, say) from the file's contents.
    const { stdout } = await run(ffprobe, ["-v", "error", "-protocol_whitelist", "file", "-f", format.demuxer, "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", path], { timeout: 10_000, windowsHide: true });
    const seconds = Number(stdout.trim());
    if (Number.isFinite(seconds) && seconds > 0) return seconds;
  } catch {
    // ffprobe is not on PATH, or could not read the file: the header decides.
  }
  return format.decodedSeconds(bytes);
}
