import { OPUS_CLOCK, writeOggOpus } from "../../shared/ogg-opus";

const BITRATE = 32_000;
const ENCODE_TIMEOUT_MS = 20_000;
/** libopus's look-ahead of 6.5 ms. Chrome 151's own header counts it in input samples, not in the 48 kHz ones Ogg Opus asks for. */
const PRE_SKIP = 312;
const FLUSH_PADDING_SECONDS = 0.02;

/** Mono frames as an Ogg Opus file from the browser's own encoder; null where it has none or it does not finish the job. */
export async function encodeOggOpus(frames: Float32Array[], rate: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (typeof AudioEncoder === "undefined") return null;
  const packets: Uint8Array[] = [];
  let encoder: AudioEncoder | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const config = { codec: "opus", sampleRate: rate, numberOfChannels: 1, bitrate: BITRATE };
    if (!(await AudioEncoder.isConfigSupported(config)).supported) return null;
    encoder = new AudioEncoder({
      output: (chunk) => {
        const packet = new Uint8Array(chunk.byteLength);
        chunk.copyTo(packet);
        packets.push(packet);
      },
      error: () => {},
    });
    encoder.configure(config);
    let samples = 0;
    const encode = (frame: Float32Array) => {
      const audio = new AudioData({
        format: "f32-planar", sampleRate: rate, numberOfFrames: frame.length, numberOfChannels: 1,
        timestamp: Math.round((samples / rate) * 1_000_000), data: frame as Float32Array<ArrayBuffer>,
      });
      encoder!.encode(audio);
      audio.close();
      samples += frame.length;
    };
    for (const frame of frames) if (frame.length) encode(frame);
    const recorded = samples;
    encode(new Float32Array(rate * FLUSH_PADDING_SECONDS));
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("The audio encoder did not finish")), ENCODE_TIMEOUT_MS);
    });
    await Promise.race([encoder.flush(), late]);
    return writeOggOpus(packets, { preSkip: PRE_SKIP, samples: Math.round((recorded * OPUS_CLOCK) / rate), inputRate: rate });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    if (encoder && encoder.state !== "closed") encoder.close();
  }
}
