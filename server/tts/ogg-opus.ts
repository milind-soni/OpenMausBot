import { oggOpusSeconds } from "../../shared/ogg-opus.ts";

const ENCODER_PADDING_SECONDS = 0.2;

export class UnreadableRecording extends Error {}

/** Undefined when the bytes are not one plain Ogg Opus recording; else whether it plays within the limit. */
export function oggOpusFits(input: Uint8Array, maxSeconds: number): boolean | undefined {
  const seconds = oggOpusSeconds(input);
  return seconds === undefined ? undefined : seconds <= maxSeconds + ENCODER_PADDING_SECONDS;
}

/** An Ogg Opus recording as 16 kHz mono 16-bit WAV. Its length is checked before anything is decoded. */
export async function oggOpusWav(input: Uint8Array, maxSeconds: number, signal: AbortSignal): Promise<Buffer> {
  try {
    return await unpack(input, maxSeconds, signal);
  } catch (error) {
    throw new UnreadableRecording(error instanceof Error ? error.message : String(error));
  }
}

async function unpack(input: Uint8Array, maxSeconds: number, signal: AbortSignal): Promise<Buffer> {
  const fits = oggOpusFits(input, maxSeconds);
  if (fits === undefined) throw new Error("Invalid voice data");
  if (!fits) throw new Error("Voice limit");
  const { OggOpusDecoder } = await import("ogg-opus-decoder");
  const decoder = new OggOpusDecoder();
  await decoder.ready;
  const pcm: Buffer[] = [];
  let samples = 0;
  function append(part: Awaited<ReturnType<typeof decoder.decode>>) {
    if (part.errors.length) throw new Error("Invalid voice data");
    if (!part.samplesDecoded) return;
    const count = Math.floor(part.samplesDecoded / 3);
    samples += count;
    if (samples > maxSeconds * 16000 || part.sampleRate !== 48000) throw new Error("Voice limit");
    const data = Buffer.alloc(count * 2);
    const [left, right] = part.channelData;
    if (!left || part.channelData.length > 2) throw new Error("Invalid channels");
    for (let i = 0; i < count; i++) {
      const at = 3 * i;
      const sum = left[at]! + left[at + 1]! + left[at + 2]!;
      const sample = right ? (sum + right[at]! + right[at + 1]! + right[at + 2]!) / 6 : sum / 3;
      data.writeInt16LE(Math.round(Math.min(1, Math.max(-1, sample)) * 32767), i * 2);
    }
    pcm.push(data);
  }
  try {
    for (let pos = 0; pos < input.length; pos += 8192) {
      signal.throwIfAborted();
      append(await decoder.decode(input.subarray(pos, pos + 8192)));
    }
    append(await decoder.flush());
    if (!samples) throw new Error("Empty voice note");
    const header = Buffer.alloc(44);
    header.write("RIFF");
    header.writeUInt32LE(samples * 2 + 36, 4);
    header.write("WAVEfmt ", 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(16000, 24);
    header.writeUInt32LE(32000, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36);
    header.writeUInt32LE(samples * 2, 40);
    return Buffer.concat([header, ...pcm]);
  } finally { decoder.free(); }
}
