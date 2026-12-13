import { freeFallback, rankAis } from "../../shared/ai-ranking";
import type { ImageProvider } from "../../shared/image-generation";
import type { VideoProvider } from "../../shared/video-generation";
import type { LiveProvider, LiveSettings } from "../../shared/wire";
import { t } from "@/lib/i18n";
import type { Bot, ConfigStatus, InstanceInfo } from "@/state/store";

export type AiJob = "chat" | "routing" | "calls" | "dictation" | "readAloud" | "images" | "video";

/** `ready`: a provider does this job; `auto`: one is picked for each request; `off`: set up but switched off;
 * `notSet`: nothing does it yet. */
export type AiJobState = "ready" | "auto" | "off" | "notSet";

export interface AiJobRow {
  job: AiJob;
  state: AiJobState;
  /** The provider's own name, or null while none does the job. */
  provider: string | null;
  /** The exact model id; null when the provider uses its own default. */
  model: string | null;
  /** `bot`: each bot has its own; `device`: this computer decides; `workspace`: one setting for every bot. */
  scope: "workspace" | "bot" | "device";
  /** Bots that use something else than this row says, by name. */
  overrides: string[];
}

type TtsProvider = NonNullable<NonNullable<ConfigStatus["tts"]>["provider"]>;
type DeciderProvider = NonNullable<ConfigStatus["decider"]>["provider"];

const TTS_NAME: Record<TtsProvider, string> = {
  elevenlabs: "ElevenLabs", fish: "Fish Audio", system: "", chatterbox: "Chatterbox", xai: "Grok (xAI)",
  gemini: "Gemini", openai: "OpenAI", deepseek: "DeepSeek", cartesia: "Cartesia",
};
const LIVE_NAME: Record<LiveProvider, string> = {
  openai: "OpenAI", azure: "Azure OpenAI", fish: "Fish Audio", gemini: "Gemini", elevenlabs: "ElevenLabs", custom: "", codex: "Codex",
};
const DECIDER_NAME: Record<DeciderProvider, string> = {
  jev: "Jev", workersai: "Cloudflare Workers AI", openrouter: "OpenRouter", custom: "", gemini: "Gemini",
};
const MEDIA_NAME: Record<ImageProvider | VideoProvider, string> = {
  openai: "OpenAI", gemini: "Gemini", openrouter: "OpenRouter", xai: "Grok (xAI)", modelgo: "ModelGo", higgsfield: "Higgsfield", custom: "",
};
/** The model OpenAI GPT-Live calls run, and Azure or a custom gateway when no other is named. */
const GPT_LIVE = "gpt-live-1";

export interface WhoDoesWhatInput {
  config: ConfigStatus | null;
  instances: readonly Pick<InstanceInfo, "instanceId" | "driverKind" | "displayName" | "snapshot" | "models" | "access">[];
  bots: readonly Pick<Bot, "name" | "modelSelection" | "voice" | "liveOverride">[];
  /** The speech-to-text model this computer hears with, by name; null when it has none; undefined where the app can't tell. */
  localVoice?: string | null;
}

const row = (job: AiJob, scope: AiJobRow["scope"], fields: Partial<AiJobRow> = {}): AiJobRow =>
  ({ job, state: "notSet", provider: null, model: null, scope, overrides: [], ...fields });

const blank = (text: string | undefined | null) => (text?.trim() ? text.trim() : null);
/** A brand keeps its own name; a custom endpoint and the system voice are named in the app's language. */
const named = (names: Record<string, string>, provider: string) =>
  provider === "custom" ? t("settings.ai.who.custom") : provider === "system" ? t("settings.ai.who.systemVoice") : names[provider] || provider;

function chatRow({ instances, bots }: WhoDoesWhatInput): AiJobRow {
  const name = (instanceId: string) => instances.find((instance) => instance.instanceId === instanceId)?.displayName ?? instanceId;
  const key = (bot: WhoDoesWhatInput["bots"][number]) => `${bot.modelSelection.instanceId}\u0000${bot.modelSelection.model}`;
  const chosen = bots.filter((bot) => bot.modelSelection?.instanceId);
  if (chosen.length) {
    const counts = new Map<string, number>();
    for (const bot of chosen) counts.set(key(bot), (counts.get(key(bot)) ?? 0) + 1);
    const usual = [...counts.entries()].reduce((best, entry) => (entry[1] > best[1] ? entry : best))[0];
    const most = chosen.find((bot) => key(bot) === usual)!.modelSelection;
    return row("chat", "bot", {
      state: "ready", provider: name(most.instanceId), model: blank(most.model),
      overrides: chosen.filter((bot) => key(bot) !== usual).map((bot) => bot.name),
    });
  }
  const ready = instances.filter((instance) => instance.snapshot.state === "available" && instance.snapshot.unverified !== true
    && (instance.access === "custom" || instance.snapshot.authenticated !== false));
  const ranked = rankAis(ready);
  const pick = ranked.find((instance) => !freeFallback(instance)) ?? ranked[0];
  return pick ? row("chat", "bot", { state: "ready", provider: pick.displayName, model: blank(pick.models.default) }) : row("chat", "bot");
}

function routingRow({ config }: WhoDoesWhatInput): AiJobRow {
  const decider = config?.decider;
  if (!decider?.configured) return row("routing", "workspace");
  return row("routing", "workspace", {
    state: decider.enabled ? "ready" : "off",
    provider: decider.included ? t("settings.ai.who.cloudPlan") : named(DECIDER_NAME, decider.provider),
    model: blank(decider.model),
  });
}

function liveModel(live: LiveSettings, provider: LiveProvider): string | null {
  if (provider === "openai") return GPT_LIVE;
  if (provider === "azure") return blank(live.azureDeployment) ?? GPT_LIVE;
  if (provider === "custom") return blank(live.customModel) ?? GPT_LIVE;
  if (provider === "gemini") return blank(live.geminiModel);
  return null;
}

function callsRow({ config, bots }: WhoDoesWhatInput): AiJobRow {
  const live = config?.live;
  const provider = live?.provider ?? "openai";
  const overrides = bots.filter((bot) => bot.liveOverride && bot.liveOverride.provider !== provider).map((bot) => bot.name);
  if (!live?.configured) return row("calls", "workspace", { overrides });
  return row("calls", "workspace", { state: "ready", provider: named(LIVE_NAME, provider), model: liveModel(live, provider), overrides });
}

function dictationRow({ config, localVoice }: WhoDoesWhatInput): AiJobRow {
  if (config?.tts?.hearWith === "elevenlabs") return row("dictation", "workspace", { state: "ready", provider: "ElevenLabs" });
  if (localVoice) return row("dictation", "device", { state: "ready", provider: t("settings.ai.who.thisComputer"), model: localVoice });
  return row("dictation", "device");
}

function readAloudRow({ config, bots }: WhoDoesWhatInput): AiJobRow {
  const tts = config?.tts;
  const overrides = bots.filter((bot) => blank(bot.voice) && bot.voice !== tts?.voice).map((bot) => bot.name);
  if (!tts?.ready) return row("readAloud", "workspace", { overrides });
  const provider = tts.provider ?? "elevenlabs";
  return row("readAloud", "workspace", {
    state: "ready", provider: tts.included ? t("settings.ai.who.cloudPlan") : named(TTS_NAME, provider),
    model: blank(provider === "fish" ? tts.fishModel : tts.model), overrides,
  });
}

function imagesRow({ config }: WhoDoesWhatInput): AiJobRow {
  const status = config?.imageGen;
  if (!status?.ready) return row("images", "workspace");
  if (status.auto) return row("images", "workspace", { state: "auto" });
  const slot = status.primary?.configured !== false && status.primary ? status.primary
    : status.fallback?.configured ? status.fallback
    : status.provider ? { provider: status.provider, model: status.model ?? "" } : null;
  if (!slot) return row("images", "workspace");
  return row("images", "workspace", { state: "ready", provider: named(MEDIA_NAME, slot.provider), model: blank(slot.model) });
}

function videoRow({ config }: WhoDoesWhatInput): AiJobRow {
  const status = config?.videoGen;
  if (!status?.ready) return row("video", "workspace");
  if (status.auto) return row("video", "workspace", { state: "auto" });
  return row("video", "workspace", { state: "ready", provider: named(MEDIA_NAME, status.provider), model: blank(status.model) });
}

/** Which provider and model does each AI job, read from the settings that already choose them. */
export function whoDoesWhat(input: WhoDoesWhatInput): AiJobRow[] {
  return [chatRow(input), routingRow(input), callsRow(input), dictationRow(input), readAloudRow(input), imagesRow(input), videoRow(input)];
}
