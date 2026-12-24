/** In the order one is picked when the person never chose: the first with a key. */
export const VIDEO_PROVIDERS = ["openrouter", "gemini", "xai", "modelgo"] as const;
export type VideoProvider = (typeof VIDEO_PROVIDERS)[number];

export const VIDEO_DEFAULT_MODELS: Record<VideoProvider, string> = { openrouter: "google/gemini-omni-1.2-flash", gemini: "gemini-omni-1.2-flash", xai: "grok-imagine-video-1.5", modelgo: "veo-3.1-lite" };
export const VIDEO_MAX_PER_TURN_DEFAULT = 12;
export const VIDEO_MAX_PER_TURN_LIMIT = 30;
export const VIDEO_DAILY_USD_DEFAULT = 20;
export const VIDEO_DAILY_USD_LIMIT = 1000;

/** `config.json` → `videoGen`. The key is the provider's connection's, never stored here. */
export interface VideoGenerationConfig {
  provider?: VideoProvider;
  model?: string;
  /** The most clips a bot may make in one reply, 1 to 30; 12 when unset. */
  maxPerTurn?: number;
  /** The most dollars bots may spend on clips in one local day, 1 to 1000; 20 when unset. */
  dailyUsd?: number;
}

/** A model Settings offers, with what one second costs at 720p with the model's default sound; null when no price is listed. */
export interface VideoModelChoice {
  id: string;
  name: string;
  usdPerSecond: number | null;
}

/** `source: "builtin"` means the live catalog could not be loaded: only the default model is listed, without a price. */
export interface VideoModelList {
  source: VideoProvider | "builtin";
  models: VideoModelChoice[];
}

/** What Settings' Test learns; no clip is made. */
export type VideoProviderTest =
  | { ok: true; freeTier?: boolean }
  | { ok: false; reason: "no_key" | "rejected" | "unreachable" | "unexpected" }
  /** `protocol_missing`: ModelGo has the model, but not on its unified video API. */
  | { ok: false; reason: "model_missing" | "protocol_missing"; model: string };
