export const MINIMAX_REGIONS = ["global", "cn"] as const;
export type MiniMaxRegion = typeof MINIMAX_REGIONS[number];
export const MINIMAX_TTS_MODELS = ["speech-2.8-hd", "speech-2.8-turbo"] as const;
export const DEFAULT_MINIMAX_MODEL = MINIMAX_TTS_MODELS[0];

export function miniMaxVoiceId(region: MiniMaxRegion, id: string): string {
  return `minimax:${region}:${id.trim()}`;
}

export function isMiniMaxVoice(id: string | undefined): boolean {
  return Boolean(id?.startsWith("minimax:"));
}

export function miniMaxVoiceValue(id: string | undefined, region: MiniMaxRegion): string | undefined {
  const prefix = `minimax:${region}:`;
  return id?.startsWith(prefix) ? id.slice(prefix.length).trim() || undefined : undefined;
}
