import { z } from "zod";
import { MINIMAX_REGIONS } from "../../shared/minimax-voice.ts";
import { hearingConfigShape } from "./hearing-config.ts";
import { FISH_TTS_MODELS, fishSynthesisSchema } from "../../shared/fish-voice.ts";
import { CALL_PAUSE_MS_MAX, CALL_PAUSE_MS_MIN } from "../../shared/live-call.ts";
import { VOICE_PLAYBACK_RATES, type VoicePlaybackRate } from "../../shared/voice-playback.ts";

export { FISH_TTS_MODELS, type FishTtsModel } from "../../shared/fish-voice.ts";

export const voiceProviders = ["elevenlabs", "fish", "system", "chatterbox", "xai", "gemini", "openai", "deepseek", "cartesia", "minimax"] as const;
export type VoiceProvider = (typeof voiceProviders)[number];
const key = z.string().trim().optional();

export const ttsConfigSchema = z.object({
  key,
  fishKey: key,
  geminiKey: key,
  cartesiaKey: key,
  minimaxKey: key,
  minimaxCnKey: key,
  minimaxRegion: z.enum(MINIMAX_REGIONS).optional(),
  minimaxModel: z.string().trim().min(1).max(100).optional(),
  minimaxSynthesis: z.object({ speed: z.number().min(0.5).max(2).optional(), vol: z.number().gt(0).max(10).optional(), pitch: z.number().int().min(-12).max(12).optional() }).optional(),
  cartesiaModel: z.string().trim().max(100).optional(),
  cartesiaLanguage: z.string().trim().regex(/^(?:[a-z]{2,3}(?:-[A-Z]{2})?)?$/, "Use a Cartesia language code such as nl or en-GB").optional(),
  voice: z.string().optional(),
  provider: z.enum(voiceProviders).optional(),
  baseUrl: z.string().trim().max(2048)
    .refine((value) => !value || /^https?:\/\//i.test(value), "the Chatterbox server address must start with http:// or https://").optional(),
  model: z.string().optional(),
  ...hearingConfigShape,
  fishModel: z.enum(FISH_TTS_MODELS).optional(),
  fishSynthesis: fishSynthesisSchema.optional(),
  everyReply: z.boolean().optional(),
  playbackRate: z.number().refine((value): value is VoicePlaybackRate => VOICE_PLAYBACK_RATES.includes(value as VoicePlaybackRate), "playbackRate must be a supported voice speed").optional(),
  callPauseMs: z.number().int().min(CALL_PAUSE_MS_MIN).max(CALL_PAUSE_MS_MAX).optional(),
});

export type TtsConfig = z.output<typeof ttsConfigSchema>;
