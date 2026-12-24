/** Silent 16-bit mono PCM WAV audio, `seconds` long. */
export function wavBytes(seconds: number, rate = 22050): Buffer {
  const data = Math.round(seconds * rate) * 2;
  const head = Buffer.alloc(44);
  head.write("RIFF", 0); head.writeUInt32LE(36 + data, 4); head.write("WAVEfmt ", 8); head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write("data", 36); head.writeUInt32LE(data, 40);
  return Buffer.concat([head, Buffer.alloc(data)]);
}

/** `count` silent frames, each a 4-byte MPEG audio `header` padded to `size` bytes. */
export function mpegFrames(header: readonly number[], size: number, count: number): Buffer {
  return Buffer.concat(Array.from({ length: count }, () => {
    const frame = Buffer.alloc(size);
    Buffer.from(header).copy(frame);
    return frame;
  }));
}

/** MPEG 1 Layer III, 128 kb/s, 44.1 kHz, stereo: 417 bytes and 1152 samples a frame. */
export const MPEG1_HEADER = [0xff, 0xfb, 0x90, 0x00] as const;

/** `count` frames of MP3, count * 1152 / 44100 seconds long. */
export const mp3Bytes = (count: number) => mpegFrames(MPEG1_HEADER, 417, count);
