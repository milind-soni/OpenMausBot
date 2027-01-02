import { botCallVoice, CODEX_LIVE_VOICE_OPTIONS, codexLiveVoice, GEMINI_LIVE_VOICE_OPTIONS, geminiLiveVoice, LIVE_VOICE_OPTIONS } from "../../shared/live-call";
import type { LiveSettings } from "../../shared/wire";

type VoiceChoice = { id: string; label: string };

/** The bots that keep a read-aloud voice of their own instead of the default for all bots. */
export function botsWithOwnReadAloudVoice<B extends { name: string; voice?: string }>(bots: readonly B[]): B[] {
  return bots.filter((bot) => Boolean(bot.voice?.trim()));
}

/** The bots that keep a Live call voice of their own. A saved voice of the other service's kind is not used, so it does not count. */
export function botsWithOwnLiveVoice<B extends { name: string; liveVoice?: string }>(bots: readonly B[], kind: boolean | "codex"): B[] {
  return bots.filter((bot) => Boolean(botCallVoice(bot.liveVoice, "", kind)));
}

/** The Live call voice every bot without its own uses, and the voices the current service offers. */
export function liveDefaultVoice(live: Pick<LiveSettings, "provider" | "voice" | "geminiVoice" | "codexVoice">): { voice: string; gemini: boolean; codex: boolean; options: ReadonlyArray<VoiceChoice> } {
  const gemini = live.provider === "gemini";
  const codex = live.provider === "codex";
  return {
    voice: gemini ? geminiLiveVoice(live.geminiVoice) : codex ? codexLiveVoice(live.codexVoice) : live.voice || LIVE_VOICE_OPTIONS[0]!.id,
    gemini,
    codex,
    options: gemini ? GEMINI_LIVE_VOICE_OPTIONS : codex ? CODEX_LIVE_VOICE_OPTIONS : LIVE_VOICE_OPTIONS,
  };
}

/** Fish Audio and ElevenLabs Live calls speak in their agent's voice: neither has a voice to pick. */
export function livePicksVoice(provider: LiveSettings["provider"]): boolean {
  return provider !== "fish" && provider !== "elevenlabs";
}

/** How the default voice reads where a bot follows it: the voice's name when the list has it, else the service's. */
export function defaultVoiceName(id: string, voices: ReadonlyArray<VoiceChoice>, service: string): string {
  return voices.find((voice) => voice.id === id)?.label ?? service;
}

/** At most `limit` names, then how many more. */
export function nameList(names: readonly string[], limit = 3): { shown: string; more: number } {
  return { shown: names.slice(0, limit).join(", "), more: Math.max(0, names.length - limit) };
}
