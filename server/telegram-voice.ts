import type { AppConfig } from "./config.ts";
import { hearing } from "./tts/hearing.ts";
import { speak, voiceReady } from "./tts/index.ts";

export const MAX_VOICE_SECONDS = 120;
export const MAX_VOICE_BYTES = 4 * 1024 * 1024;

export async function voiceWav(input: Buffer, signal: AbortSignal) {
  if (input.length > MAX_VOICE_BYTES || input.toString("ascii", 0, 4) !== "OggS" ||
    input.toString("ascii", 28, 36) !== "OpusHead" || ![1, 2].includes(input[37]!)) throw new Error("Invalid Telegram voice note");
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
    if (samples > MAX_VOICE_SECONDS * 16000 || part.sampleRate !== 48000) throw new Error("Voice limit");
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

export function telegramVoice(config: () => AppConfig) {
  return {
    canHear: () => !("error" in hearing(config())),
    canSpeak: () => voiceReady(config()),
    async hear(input: Buffer, signal: AbortSignal) {
      const provider = hearing(config());
      if ("error" in provider) throw new Error("Hearing unavailable");
      const wav = await voiceWav(input, signal);
      signal.throwIfAborted();
      const text = (await provider.transcribe(wav, signal)).trim();
      if (!text || text.length > 16000) throw new Error("Invalid transcript");
      return text;
    },
    speak: (text: string, signal: AbortSignal) => speak(config(), text, undefined, undefined, signal),
  };
}
