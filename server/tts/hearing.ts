import type { AppConfig } from "../config.ts";
import { voiceCredential } from "../included-services.ts";
import { AudioRefused, TRANSCRIBE_TIMEOUT_MS, type RecordingMime } from "./audio-refused.ts";
import * as elevenlabs from "./elevenlabs.ts";
import * as deepseek from "./deepseek.ts";
import * as fish from "./fish.ts";
import { usableSttKey } from "./hearing-config.ts";
import * as openaiCompatStt from "./openai-compat-stt.ts";
import { voiceProvider } from "./index.ts";
import { oggOpusFits } from "./ogg-opus.ts";

export const TRANSCRIBE_MAX_BYTES = 12 * 1024 * 1024;

export type Recording =
  | { mime: "audio/wav"; bytes: Uint8Array }
  | { mime: "audio/ogg"; bytes: Uint8Array; unpack(): Promise<Uint8Array> };

/** OMB_HEAR_NO_VERBATIM=1 asks Scribe to leave out filler words, false starts and non-speech sounds (its `no_verbatim`,
 * which scribe_v2 and later take). */
const scribeNoVerbatim = (env: NodeJS.ProcessEnv = process.env): boolean => env.OMB_HEAR_NO_VERBATIM === "1";

function selection(cfg: AppConfig) {
  // Explicit OpenAI-compatible STT when chosen with a server URL; else Scribe when chosen with own ElevenLabs key;
  // else DeepSeek voice hears with DeepSeek alone; otherwise Fish Audio, then own ElevenLabs key (never the plan's
  // included voice), and finally OpenAI-compatible STT when a server URL is configured and not opted out via "device".
  const sttBaseUrl = cfg.tts?.sttBaseUrl?.trim() ?? "";
  const openaiCompatChosen = cfg.tts?.hearWith === "openaiCompat" && Boolean(sttBaseUrl);
  const openaiCompatOptedOut = cfg.tts?.hearWith === "device";
  const ownEleven = voiceCredential(cfg.tts?.key);
  const scribeChosen = !openaiCompatChosen && cfg.tts?.hearWith === "elevenlabs" && ownEleven !== null && !ownEleven.included;
  const deepseekKey = !openaiCompatChosen && !scribeChosen && voiceProvider(cfg) === "deepseek" ? (cfg.deepseek?.key ?? "") : null;
  const key = !openaiCompatChosen && deepseekKey === null && !scribeChosen ? cfg.tts?.fishKey : undefined;
  const own = openaiCompatChosen || key || deepseekKey !== null ? null : ownEleven;
  const eleven = own?.included ? null : own;
  const openaiCompat = openaiCompatChosen || (!openaiCompatOptedOut && !scribeChosen && deepseekKey === null && !key && !eleven && Boolean(sttBaseUrl))
    ? {
        baseUrl: sttBaseUrl,
        model: cfg.tts?.sttModel?.trim() || undefined,
        key: usableSttKey(cfg.tts),
        language: cfg.tts?.hearLanguage || undefined,
      }
    : null;
  return { openaiCompat, deepseekKey, key, eleven, scribeChosen };
}

export function hearing(cfg: AppConfig) {
  const { openaiCompat, deepseekKey, key, eleven, scribeChosen } = selection(cfg);
  if (deepseekKey === "") return { error: "serverError.voice.deepseekKeyRequired" } as const;
  if (!openaiCompat && deepseekKey === null && !key && !eleven) return { error: "serverError.voice.fishKeyRequired" } as const;
  const send = (audio: Uint8Array, mime: RecordingMime, within: AbortSignal) => openaiCompat
    ? openaiCompatStt.transcribe(audio, mime, openaiCompat, within)
    : key
      ? fish.transcribe(audio, mime, key, within)
      : elevenlabs.transcribe(audio, mime, eleven!.token, eleven!.api, within, scribeChosen ? cfg.tts?.hearLanguage : undefined, scribeNoVerbatim());
  return {
    name: openaiCompat ? "openai-compat" : deepseekKey ? "deepseek" : key ? "fish" : "elevenlabs",
    stillSelected(current: AppConfig) {
      const next = selection(current);
      return next.openaiCompat?.baseUrl === openaiCompat?.baseUrl
        && next.openaiCompat?.model === openaiCompat?.model
        && next.openaiCompat?.key === openaiCompat?.key
        && next.openaiCompat?.language === openaiCompat?.language
        && next.deepseekKey === deepseekKey && next.key === key && next.eleven?.token === eleven?.token;
    },
    maxBytes: deepseekKey ? deepseek.ASR_MAX_BYTES : TRANSCRIBE_MAX_BYTES,
    async transcribe(recording: Recording, signal: AbortSignal): Promise<string> {
      const within = AbortSignal.any([signal, AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS)]);
      if (recording.mime === "audio/ogg" && deepseekKey && oggOpusFits(recording.bytes, deepseek.ASR_MAX_SECONDS) === false) {
        throw deepseek.tooLong();
      }
      if (recording.mime === "audio/ogg" && !deepseekKey) {
        try {
          const text = await send(recording.bytes, recording.mime, within);
          if (text) return text;
        } catch (error) {
          if (!(error instanceof AudioRefused)) throw error;
        }
        signal.throwIfAborted();
      }
      const wav = recording.mime === "audio/ogg" ? await recording.unpack() : recording.bytes;
      signal.throwIfAborted();
      return deepseekKey ? deepseek.transcribe(wav, deepseekKey, signal) : send(wav, "audio/wav", within);
    },
  };
}
