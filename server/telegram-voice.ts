import { plainOggOpus } from "../shared/ogg-opus.ts";
import type { AppConfig } from "./config.ts";
import { hearing } from "./tts/hearing.ts";
import { speak, voiceReady } from "./tts/index.ts";
import { oggOpusWav } from "./tts/ogg-opus.ts";

export const MAX_VOICE_SECONDS = 120;
export const MAX_VOICE_BYTES = 4 * 1024 * 1024;

export async function voiceWav(input: Buffer, signal: AbortSignal) {
  if (input.length > MAX_VOICE_BYTES || input.toString("ascii", 0, 4) !== "OggS" ||
    input.toString("ascii", 28, 36) !== "OpusHead" || ![1, 2].includes(input[37]!)) throw new Error("Invalid Telegram voice note");
  return oggOpusWav(input, MAX_VOICE_SECONDS, signal);
}

export function telegramVoice(config: () => AppConfig) {
  return {
    canHear: () => !("error" in hearing(config())),
    canSpeak: () => voiceReady(config()),
    async hear(input: Buffer, signal: AbortSignal) {
      const provider = hearing(config());
      if ("error" in provider) throw new Error("Hearing unavailable");
      const plain = input.length > MAX_VOICE_BYTES ? undefined : plainOggOpus(input, MAX_VOICE_SECONDS);
      const wav = await voiceWav(plain ? Buffer.from(plain) : input, signal);
      signal.throwIfAborted();
      const text = (await provider.transcribe(plain
        ? { mime: "audio/ogg", bytes: plain, unpack: async () => wav }
        : { mime: "audio/wav", bytes: wav }, signal)).trim();
      if (!text || text.length > 16000) throw new Error("Invalid transcript");
      return text;
    },
    speak: (text: string, signal: AbortSignal) => speak(config(), text, undefined, undefined, signal),
  };
}
