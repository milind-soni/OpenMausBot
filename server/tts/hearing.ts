import type { AppConfig } from "../config.ts";
import { voiceCredential } from "../included-services.ts";
import * as elevenlabs from "./elevenlabs.ts";
import * as deepseek from "./deepseek.ts";
import * as fish from "./fish.ts";
import { voiceProvider } from "./index.ts";

export const TRANSCRIBE_MAX_BYTES = 12 * 1024 * 1024;

export function hearing(cfg: AppConfig) {
  // Scribe when the person chose it and their own ElevenLabs key is saved; else DeepSeek voice hears with DeepSeek
  // alone; otherwise Fish Audio first, then the person's own ElevenLabs key (never the plan's included voice).
  const ownEleven = voiceCredential(cfg.tts?.key);
  const scribeChosen = cfg.tts?.hearWith === "elevenlabs" && ownEleven !== null && !ownEleven.included;
  const deepseekKey = !scribeChosen && voiceProvider(cfg) === "deepseek" ? (cfg.deepseek?.key ?? "") : null;
  const key = deepseekKey === null && !scribeChosen ? cfg.tts?.fishKey : undefined;
  const own = key || deepseekKey !== null ? null : ownEleven;
  const eleven = own?.included ? null : own;
  if (deepseekKey === "") return { error: "serverError.voice.deepseekKeyRequired" } as const;
  if (deepseekKey === null && !key && !eleven) return { error: "serverError.voice.fishKeyRequired" } as const;
  return {
    maxBytes: deepseekKey ? deepseek.ASR_MAX_BYTES : TRANSCRIBE_MAX_BYTES,
    transcribe: (audio: Uint8Array, signal: AbortSignal) => deepseekKey
      ? deepseek.transcribe(audio, deepseekKey, signal)
      : key ? fish.transcribe(audio, "audio/wav", key) : elevenlabs.transcribe(audio, "audio/wav", eleven!.token, eleven!.api, scribeChosen ? cfg.tts?.hearLanguage : undefined),
  };
}
