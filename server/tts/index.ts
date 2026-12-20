import type { AppConfig } from "../config.ts";
import { voiceCredential } from "../included-services.ts";
import { connectionKey } from "../media-connections.ts";
import * as chatterbox from "./chatterbox.ts";
import * as elevenlabs from "./elevenlabs.ts";
import * as openai from "./openai.ts";
import * as grok from "./grok.ts";
import * as fish from "./fish.ts";
import * as gemini from "./gemini.ts";
import * as deepseek from "./deepseek.ts";
import * as systemVoices from "./system-voices.ts";

import * as cartesia from "./cartesia.ts";
import * as minimax from "./minimax.ts";
import { DEFAULT_MINIMAX_MODEL, isMiniMaxVoice, miniMaxVoiceValue } from "../../shared/minimax-voice.ts";
import { voiceProviders, type VoiceProvider } from "./config.ts";
export type { VoiceProvider } from "./config.ts";

export class NoVoiceConfigured extends Error {
  // Not a parameter property: the harness runs under strip-only `node --experimental-strip-types`, which rejects one at load.
  readonly reason: "key" | "voice";

  constructor(reason: "key" | "voice", hint?: string) {
    super(
      hint ??
        (reason === "key"
          ? "Add an ElevenLabs key in Settings on the computer to turn on voice."
          : "Pick a voice in the agent profile."),
    );
    this.reason = reason;
  }
}

const elevenLabs = (cfg: AppConfig) => voiceCredential(cfg.tts?.key);
const geminiKey = (cfg: AppConfig) => connectionKey(cfg, "gemini");
/** A bot's voice from another provider's catalog speaks in the workspace's DeepSeek voice. */
const miniMaxRegion = (cfg: AppConfig) => cfg.tts?.minimaxRegion ?? "global";
const miniMaxKey = (cfg: AppConfig) => miniMaxRegion(cfg) === "cn" ? cfg.tts?.minimaxCnKey : cfg.tts?.minimaxKey;
const miniMaxVoice = (cfg: AppConfig, voiceId?: string) => miniMaxVoiceValue(voiceId, miniMaxRegion(cfg)) ?? (isMiniMaxVoice(cfg.tts?.voice) ? miniMaxVoiceValue(cfg.tts?.voice, miniMaxRegion(cfg)) : cfg.tts?.voice);
const deepseekVoice = (cfg: AppConfig, voiceId?: string) => (deepseek.isDeepSeekVoice(voiceId) ? voiceId : cfg.tts?.voice ?? "");

/**
 * Resolves the active voice synthesis provider from configuration.
 * @param cfg The application configuration.
 * @returns The resolved VoiceProvider name.
 */
export function voiceProvider(cfg: AppConfig): VoiceProvider {
  const provider = cfg.tts?.provider;
  if (provider && voiceProviders.includes(provider)) return provider;
  return systemVoices.speaksWithoutPick() && !elevenLabs(cfg) ? "system" : "elevenlabs";
}

/**
 * Determines whether the credentials or requirements for the active voice provider are met.
 * @param cfg The application configuration.
 * @returns True if provider requirements are configured.
 */
export function providerConfigured(cfg: AppConfig): boolean {
  const provider = voiceProvider(cfg);
  if (provider === "gemini") return Boolean(geminiKey(cfg));
  if (provider === "minimax") return Boolean(miniMaxKey(cfg));
  if (provider === "cartesia") return Boolean(cfg.tts?.cartesiaKey);
  if (provider === "openai") return Boolean(cfg.openai?.key);
  if (provider === "deepseek") return Boolean(cfg.deepseek?.key);
  if (provider === "xai") return Boolean(cfg.xai?.key);
  if (provider === "system") return systemVoices.systemVoicesAvailable();
  if (provider === "chatterbox") return Boolean(cfg.tts?.baseUrl?.trim());
  if (provider === "fish") return Boolean(cfg.tts?.fishKey);
  return Boolean(elevenLabs(cfg));
}

/**
 * Determines whether the active voice provider is fully configured with a valid voice selection.
 * @param cfg The application configuration.
 * @returns True if provider has both key and configured voice.
 */
export function voiceConfigured(cfg: AppConfig): boolean {
  const provider = voiceProvider(cfg);
  if (provider === "gemini") return Boolean(geminiKey(cfg) && gemini.isSupportedVoice(cfg.tts?.voice));
  if (provider === "minimax") return Boolean(miniMaxKey(cfg) && miniMaxVoice(cfg));
  if (provider === "cartesia") return Boolean(cfg.tts?.cartesiaKey && cfg.tts?.voice);
  if (provider === "openai") return Boolean(cfg.openai?.key && cfg.tts?.voice);
  if (provider === "deepseek") return Boolean(cfg.deepseek?.key && deepseek.isDeepSeekVoice(cfg.tts?.voice));
  if (provider === "xai") return Boolean(cfg.xai?.key && cfg.tts?.voice);
  if (provider === "system") {
    return systemVoices.systemVoicesAvailable() && (Boolean(cfg.tts?.voice) || systemVoices.speaksWithoutPick());
  }
  if (provider === "chatterbox") return Boolean(cfg.tts?.baseUrl?.trim() && cfg.tts?.voice);
  if (provider === "fish") return Boolean(cfg.tts?.fishKey && cfg.tts?.voice);
  return Boolean(elevenLabs(cfg) && cfg.tts?.voice);
}

/**
 * Checks whether voice synthesis is ready to execute with an optional override voice.
 * @param cfg The application configuration.
 * @param voiceId Optional override voice ID.
 * @returns True if ready to synthesize speech.
 */
export function voiceReady(cfg: AppConfig, voiceId?: string): boolean {
  const provider = voiceProvider(cfg);
  if (provider === "gemini") return Boolean(geminiKey(cfg) && gemini.isSupportedVoice(voiceId || cfg.tts?.voice));
  if (provider === "minimax") return Boolean(miniMaxKey(cfg) && miniMaxVoice(cfg, voiceId));
  if (isMiniMaxVoice(voiceId)) voiceId = undefined;
  if (provider === "cartesia") return Boolean(cfg.tts?.cartesiaKey && (voiceId || cfg.tts?.voice));
  if (provider === "openai") return Boolean(cfg.openai?.key && (voiceId || cfg.tts?.voice));
  if (provider === "deepseek") return Boolean(cfg.deepseek?.key && deepseek.isDeepSeekVoice(deepseekVoice(cfg, voiceId)));
  if (provider === "xai") return Boolean(cfg.xai?.key && (voiceId || cfg.tts?.voice));
  if (provider === "system") {
    return systemVoices.systemVoicesAvailable() && (Boolean(voiceId || cfg.tts?.voice) || systemVoices.speaksWithoutPick());
  }
  if (provider === "chatterbox") return Boolean(cfg.tts?.baseUrl?.trim() && (voiceId || cfg.tts?.voice));
  if (provider === "fish") return Boolean(cfg.tts?.fishKey && (voiceId || cfg.tts?.voice));
  return Boolean(elevenLabs(cfg) && (voiceId || cfg.tts?.voice));
}

/** generate_speech can speak: the bot's or the app's voice is ready, or this computer has voices of its own, whose default
 * speaks when none is chosen. Voice notes stay with voiceReady alone. */
export function speechReady(cfg: AppConfig, voiceId?: string, platform: string = process.platform): boolean {
  return voiceReady(cfg, voiceId) || systemVoices.systemVoicesAvailable(platform);
}

/**
 * Returns a redacted voice configuration descriptor for status and UI display. Never includes the key.
 * @param cfg The application configuration.
 * @returns An object describing the current voice configuration status.
 */
export function describeVoice(cfg: AppConfig) {
  const provider = voiceProvider(cfg);
  const included = provider === "elevenlabs" && elevenLabs(cfg)?.included === true;
  return {
    configured: providerConfigured(cfg),
    ready: voiceConfigured(cfg),
    voice: cfg.tts?.voice ?? "",
    provider,
    baseUrl: cfg.tts?.baseUrl ?? "",
    model: provider === "gemini" ? (cfg.tts?.model || gemini.DEFAULT_GEMINI_MODEL) : provider === "chatterbox" ? (cfg.tts?.model ?? "") : "",
    ...(provider === "minimax" ? { minimaxRegion: miniMaxRegion(cfg), minimaxModel: cfg.tts?.minimaxModel ?? DEFAULT_MINIMAX_MODEL, ...(cfg.tts?.minimaxSynthesis ? { minimaxSynthesis: cfg.tts.minimaxSynthesis } : {}) } : {}),
    ...(provider === "fish" ? {
      fishModel: cfg.tts?.fishModel ?? fish.DEFAULT_FISH_MODEL,
      ...(cfg.tts?.fishSynthesis ? { fishSynthesis: cfg.tts.fishSynthesis } : {}),
    } : {}),
    ...(included ? { included: true as const } : {}),
    ...(cfg.tts?.everyReply ? { everyReply: true as const } : {}),
    ...(cfg.tts?.playbackRate !== undefined ? { playbackRate: cfg.tts.playbackRate } : {}),
    ...(cfg.tts?.callPauseMs !== undefined ? { callPauseMs: cfg.tts.callPauseMs } : {}),
    ...(cfg.tts?.hearWith === "elevenlabs" ? { hearWith: "elevenlabs" as const } : {}),
    ...(cfg.tts?.hearLanguage ? { hearLanguage: cfg.tts.hearLanguage } : {}),
  };
}

/**
 * Verifies an API key with the corresponding speech provider before saving.
 * @param provider A speech provider with its own API key.
 * @param key The API key to test.
 * @returns Result indicating whether the key is valid.
 */
export function verifyKey(provider: "elevenlabs" | "fish" | "gemini" | "cartesia" | "minimax" | "minimax-cn", key: string) {
  if (provider === "minimax" || provider === "minimax-cn") return minimax.verifyKey(key, provider === "minimax-cn" ? "cn" : "global");
  if (provider === "cartesia") return cartesia.verifyKey(key);
  if (provider === "fish") return fish.verifyKey(key);
  if (provider === "gemini") return gemini.verifyKey(key);
  return elevenlabs.verifyKey(key);
}

/**
 * Lists voices available for the configured TTS provider.
 * @param cfg The application configuration.
 * @param run Optional system runner for native system voices.
 * @param search Optional fish voice search filter.
 * @returns Array of available Voice descriptors.
 */
export async function listVoices(
  cfg: AppConfig,
  run?: systemVoices.Runner,
  search?: fish.VoiceSearch,
): Promise<elevenlabs.Voice[]> {
  const provider = voiceProvider(cfg);
  if (provider === "minimax") {
    const key = miniMaxKey(cfg);
    return key ? minimax.listVoices(key, miniMaxRegion(cfg), search) : [];
  }
  if (provider === "cartesia") return cfg.tts?.cartesiaKey ? cartesia.listVoices(cfg.tts.cartesiaKey, search) : [];
  if (provider === "gemini") return geminiKey(cfg) ? gemini.listVoices() : [];
  if (provider === "openai") return cfg.openai?.key ? openai.listVoices() : [];
  if (provider === "deepseek") return cfg.deepseek?.key ? deepseek.listVoices() : [];
  if (provider === "xai") return cfg.xai?.key ? grok.listVoices(cfg.xai.key) : [];
  if (provider === "system") return systemVoices.listSystemVoices(run);
  if (provider === "chatterbox") {
    const baseUrl = cfg.tts?.baseUrl?.trim();
    return baseUrl ? chatterbox.listChatterboxVoices(baseUrl) : [];
  }
  if (provider === "fish") {
    const key = cfg.tts?.fishKey;
    return key ? fish.listVoices(key, search) : [];
  }
  const credential = elevenLabs(cfg);
  if (!credential) return [];
  return elevenlabs.listVoices(credential.token, credential.api, search);
}

/**
 * Adds a shared community voice from the Voice Library to the user's account.
 * @param cfg The application configuration.
 * @param publicOwnerId Public owner ID of the shared voice.
 * @param voiceId ID of the shared voice to add.
 * @param name Display name for the added voice.
 * @returns Added voice ID.
 */
export async function addSharedVoice(cfg: AppConfig, publicOwnerId: string, voiceId: string, name: string): Promise<string> {
  const credential = voiceProvider(cfg) === "elevenlabs" ? elevenLabs(cfg) : null;
  if (!credential) throw new NoVoiceConfigured("key");
  return elevenlabs.addSharedVoice(credential.token, credential.api, publicOwnerId, voiceId, name);
}

/**
 * Synthesizes text to speech using the currently configured provider.
 * @param cfg The application configuration.
 * @param text The plain text to synthesize into spoken audio.
 * @param voiceId Optional override voice ID.
 * @param run Optional runner for system voices.
 * @param signal Cancels network speech requests when the listener stops playback.
 * @returns Synthesized audio buffer or stream promise.
 */
export function speak(cfg: AppConfig, text: string, voiceId?: string, run?: systemVoices.Runner, signal?: AbortSignal) {
  const provider = voiceProvider(cfg);
  if (provider === "minimax") {
    const key = miniMaxKey(cfg);
    if (!key) throw new NoVoiceConfigured("key", "Add a MiniMax API key in Voice settings.");
    const voice = miniMaxVoice(cfg, voiceId);
    if (!voice) throw new NoVoiceConfigured("voice");
    return minimax.synthesize(text, voice, key, miniMaxRegion(cfg), cfg.tts?.minimaxModel, signal, cfg.tts?.minimaxSynthesis);
  }
  if (isMiniMaxVoice(voiceId)) voiceId = undefined;
  if (provider === "cartesia") {
    const key = cfg.tts?.cartesiaKey;
    if (!key) throw new NoVoiceConfigured("key", "Add a Cartesia API key in Voice settings.");
    const voice = voiceId || cfg.tts?.voice;
    if (!voice) throw new NoVoiceConfigured("voice");
    return cartesia.synthesize(text, voice, key, cfg.tts?.cartesiaModel, cfg.tts?.cartesiaLanguage, signal);
  }
  if (provider === "gemini") {
    const key = geminiKey(cfg);
    if (!key) throw new NoVoiceConfigured("key", "Add a Gemini API key in Settings to use Gemini voice.");
    const voice = voiceId || cfg.tts?.voice;
    if (!voice) throw new NoVoiceConfigured("voice");
    return gemini.synthesize(text, voice, key, cfg.tts?.model, signal);
  }
  if (provider === "openai") return openai.synthesize(text, voiceId || cfg.tts?.voice || "", cfg.openai?.key || "", signal);
  if (provider === "deepseek") return deepseek.synthesize(text, deepseekVoice(cfg, voiceId), cfg.deepseek?.key || "", signal);
  if (provider === "xai") {
    const key = cfg.xai?.key;
    if (!key) throw new NoVoiceConfigured("key", "Add an xAI key in Settings to use Grok voice.");
    const voice = voiceId || cfg.tts?.voice;
    if (!voice) throw new NoVoiceConfigured("voice");
    return grok.synthesize(text, voice, key, signal);
  }
  if (provider === "system") {
    const voice = voiceId || cfg.tts?.voice;
    if (!systemVoices.systemVoicesAvailable() && !run) throw new NoVoiceConfigured("key");
    if (!voice && !systemVoices.speaksWithoutPick()) throw new NoVoiceConfigured("voice");
    return systemVoices.synthesizeSystem(text, voice, run);
  }
  if (provider === "chatterbox") {
    const baseUrl = cfg.tts?.baseUrl?.trim();
    if (!baseUrl) {
      throw new NoVoiceConfigured(
        "key",
        "Add the address of your Chatterbox server in Settings on the computer to turn on voice.",
      );
    }
    const voice = voiceId || cfg.tts?.voice;
    if (!voice) throw new NoVoiceConfigured("voice");
    return chatterbox.synthesizeChatterbox(text, voice, baseUrl, cfg.tts?.model, signal);
  }
  if (provider === "fish") {
    const key = cfg.tts?.fishKey;
    if (!key) {
      throw new NoVoiceConfigured(
        "key",
        "Add a Fish Audio key in Settings on the computer to turn on voice.",
      );
    }
    const voice = voiceId || cfg.tts?.voice;
    if (!voice) throw new NoVoiceConfigured("voice");
    return fish.synthesize(text, voice, key, cfg.tts?.fishModel, signal, cfg.tts?.fishSynthesis);
  }
  const credential = elevenLabs(cfg);
  if (!credential) throw new NoVoiceConfigured("key");
  const voice = voiceId || cfg.tts?.voice;
  if (!voice) throw new NoVoiceConfigured("voice");
  return elevenlabs.synthesize(text, voice, credential.token, credential.api, credential.included, signal).audio;
}

export type { Voice } from "./elevenlabs.ts";
