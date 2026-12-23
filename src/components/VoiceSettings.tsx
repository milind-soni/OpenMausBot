// Security: the harness holds the cloud provider keys; the renderer never talks to ElevenLabs or Fish Audio itself.
import { DEFAULT_MINIMAX_MODEL, MINIMAX_TTS_MODELS, isMiniMaxVoice, miniMaxVoiceId, miniMaxVoiceValue, type MiniMaxRegion } from "../../shared/minimax-voice";
import { DEFAULT_OPENAI_VOICE, OPENAI_VOICES } from "../../shared/openai-voice";
import { DEFAULT_DEEPSEEK_VOICE, DEEPSEEK_VOICES } from "../../shared/deepseek-voice";
import { FISH_TTS_MODELS, type FishTtsModel } from "../../shared/fish-voice";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Check, Loader2, Volume2 } from "lucide-react";

import { api, type Bot, type ConfigStatus } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useDesktopCapabilities } from "@/components/DesktopCapabilities";
import { speaker } from "@/lib/tts";
import { useSpeech } from "@/lib/tts/useSpeech";
import {
  listLocalSystemVoices,
  localSystemVoicesAvailable,
  remoteSystemVoice,
  remoteVoiceProvider,
  setRemoteSystemVoice,
  setRemoteVoiceProvider,
  type RemoteVoiceProvider,
} from "@/lib/local-voice";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { useAdvancedMode } from "@/lib/interface-mode";
import { cn } from "@/lib/cn";
import { voiceKeyDraftValue, type VoiceKeyDraft } from "@/lib/voice-key-draft";
import { VoicePicker, type PickerVoice } from "./VoicePicker";
import { Select } from "./Select";
import { Switch } from "./SettingsPrimitives";
import { KeysLink } from "./keys/KeysLink";
import { VOICE_PLAYBACK_RATES } from "../../shared/voice-playback";
import { imeComposing } from "@/lib/send-key";

const fishModelLabel: Record<FishTtsModel, LocaleKey> = {
  "s2.1-pro": "voice.fish.modelPro",
  "s2.1-pro-free": "voice.fish.modelFree",
  "s3-pro-free": "voice.fish.modelS3Free",
  "drama-3": "voice.fish.modelDrama",
};

export function VoiceSettings({
  bot,
  onPatch,
  workspaceConfigurationLocked = false,
}: {
  bot: Bot;
  onPatch: (patch: Partial<Pick<Bot, "voice" | "speakReplies" | "voiceNotes" | "voiceNoteEveryReply">> & { voicePlaybackRate?: number | null }) => void;
  workspaceConfigurationLocked?: boolean;
}) {
  const tts = useStoreSelector((state) => state.config?.tts);
  const dispatch = useStoreDispatch();
  const advanced = useAdvancedMode();

  const [keyDraft, setKeyDraft] = useState<VoiceKeyDraft>({ provider: null, value: "" });
  const [serverUrl, setServerUrl] = useState("");
  const [model, setModel] = useState("");
  const [saving, setSaving] = useState(false);
  const [savingServer, setSavingServer] = useState(false);
  const [savingFishModel, setSavingFishModel] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [voices, setVoices] = useState<Array<{ id: string; label: string; description?: string; previewUrl?: string }>>([]);
  const [loadingVoices, setLoadingVoices] = useState(false);
  const [addingVoice, setAddingVoice] = useState<PickerVoice | null>(null);
  const addGeneration = useRef(0);
  const currentBot = useRef({ id: bot.id, voice: bot.voice });
  const [addError, setAddError] = useState<string | null>(null);
  const [voiceQuery, setVoiceQuery] = useState("");
  const [miniMaxVoiceDraft, setMiniMaxVoiceDraft] = useState("");
  const [searchedQuery, setSearchedQuery] = useState("");

  const { capabilities } = useDesktopCapabilities();
  const speech = useSpeech();
  const preparingSample = speech.status === "preparing" && speech.botId === bot.id && !speech.messageId;
  const localMacClient = workspaceConfigurationLocked && localSystemVoicesAvailable();
  const [deviceProvider, setDeviceProvider] = useState<RemoteVoiceProvider>(() => remoteVoiceProvider());
  const [deviceVoice, setDeviceVoice] = useState(() => remoteSystemVoice(bot.id));
  const usesLocalSystem = localMacClient && deviceProvider === "system";
  const provider = tts?.provider ?? "elevenlabs";
  const miniMaxRegion = tts?.minimaxRegion ?? "global";
  const searchable = (provider === "minimax" || provider === "fish" || provider === "elevenlabs" || provider === "gemini" || provider === "cartesia") && !usesLocalSystem;
  const voiceSearch = searchable && provider !== "gemini" ? searchedQuery : "";
  const pickedVoice = searchable && provider !== "gemini" ? (bot.voice ?? "") : "";
  const cloudProvider = provider === "minimax"
    ? miniMaxRegion === "cn"
      ? { id: "minimax-cn" as const, name: "MiniMax", credential: "minimaxCnTtsKey" as const, configField: "minimaxCnKey" as const, placeholder: t("voice.minimax.keyPlaceholder"), keyUrl: "https://platform.minimaxi.com/" }
      : { id: "minimax" as const, name: "MiniMax", credential: "minimaxTtsKey" as const, configField: "minimaxKey" as const, placeholder: t("voice.minimax.keyPlaceholder"), keyUrl: "https://platform.minimax.io/" }
    : provider === "cartesia"
    ? { id: "cartesia" as const, name: "Cartesia", credential: "cartesiaTtsKey" as const, configField: "cartesiaKey" as const,
        placeholder: t("voice.cartesia.keyPlaceholder"), keyUrl: "https://play.cartesia.ai/keys" }
    : provider === "gemini"
    ? { id: "gemini" as const, name: "Gemini", credential: "geminiTtsKey" as const, configField: "geminiKey" as const,
        placeholder: t("voice.gemini.keyPlaceholder"), keyUrl: "https://aistudio.google.com/api-keys" }
    : provider === "fish"
    ? {
        id: "fish" as const,
        name: "Fish Audio",
        credential: "fishAudioKey" as const,
        configField: "fishKey" as const,
        placeholder: t("voice.fish.keyPlaceholder"),
        keyUrl: "https://fish.audio/app/api-keys/",
      }
    : provider === "elevenlabs"
      ? {
          id: "elevenlabs" as const,
          name: "ElevenLabs",
          credential: "ttsKey" as const,
          configField: "key" as const,
          placeholder: t("voice.elevenlabs.keyPlaceholder"),
          keyUrl: "https://elevenlabs.io/app/settings/api-keys",
        }
      : null;
  const key = cloudProvider ? voiceKeyDraftValue(keyDraft, cloudProvider.id) : "";
  const hostProviderLabel = provider === "minimax" ? t("voice.hostLabel", { provider: "MiniMax" }) : provider === "cartesia" || provider === "gemini" ? t("voice.hostLabel", { provider: provider === "cartesia" ? "Cartesia" : "Gemini" }) : provider === "fish"
    ? t("voice.hostLabel", { provider: t("voice.fish.label") })
    : provider === "elevenlabs"
      ? t("voice.hostLabel", { provider: t("voice.elevenlabs.label") })
      : provider === "chatterbox"
        ? t("voice.hostLabel", { provider: t("voice.chatterboxLabel") })
        : provider === "openai" ? t("voice.hostLabel", { provider: "OpenAI" })
          : provider === "deepseek" ? t("voice.hostLabel", { provider: "DeepSeek" })
          : provider === "xai" ? t("voice.grok.host") : t("voice.host");
  const windowsVoices = capabilities.host.platform === "win32";
  const systemVoicesAvailable = capabilities.host.platform === "darwin" || windowsVoices;
  const builtInLabel = t(windowsVoices ? "voice.windowsBuiltIn" : "voice.macBuiltIn");
  const hostConfigured = Boolean(tts?.configured);
  const included = Boolean(tts?.included);
  const configured = usesLocalSystem || hostConfigured;

  useEffect(() => {
    setDeviceVoice(remoteSystemVoice(bot.id));
  }, [bot.id]);

  useEffect(() => { currentBot.current = { id: bot.id, voice: bot.voice }; }, [bot.id, bot.voice]);

  const sampleVoice = usesLocalSystem ? deviceVoice : bot.voice;
  useEffect(() => () => {
    const playing = speaker.state;
    if (playing.status !== "idle" && playing.botId === bot.id && !playing.messageId) speaker.stop();
  }, [bot.id, sampleVoice, provider]);

  useEffect(() => {
    const timer = setTimeout(() => setSearchedQuery(voiceQuery.trim()), 300);
    return () => clearTimeout(timer);
  }, [voiceQuery]);

  useEffect(() => setVoiceQuery(""), [provider]);

  useEffect(() => {
    setServerUrl(tts?.baseUrl ?? "");
    setModel(tts?.model ?? "");
  }, [tts?.baseUrl, tts?.model]);

  // Security: discard the draft on every provider change, and keep it tagged, so one provider's credential never goes
  // to another service.
  useEffect(() => {
    setKeyDraft({ provider: null, value: "" });
  }, [provider, miniMaxRegion]);

  useEffect(() => { setVoices([]); setMiniMaxVoiceDraft(""); }, [provider, miniMaxRegion, usesLocalSystem, bot.id]);

  useEffect(() => {
    if (usesLocalSystem) {
      const load = () => setVoices(listLocalSystemVoices());
      load();
      window.speechSynthesis.addEventListener("voiceschanged", load);
      return () => window.speechSynthesis.removeEventListener("voiceschanged", load);
    }
    if (!hostConfigured) {
      setVoices([]);
      return;
    }
    let alive = true;
    setLoadingVoices(true);
    const params = new URLSearchParams();
    if (voiceSearch) params.set("q", voiceSearch);
    if ((provider === "fish" || provider === "cartesia" || provider === "minimax") && pickedVoice) params.set("current", pickedVoice);
    const query = params.toString();
    api(`/api/tts/voices${query ? `?${query}` : ""}`)
      .then((r: { voices?: typeof voices; error?: string }) => {
        if (!alive) return;
        setVoices(r.voices ?? []);
        if (r.error) setError(r.error);
      })
      .catch(() => alive && setVoices([]))
      .finally(() => alive && setLoadingVoices(false));
    return () => {
      alive = false;
    };
  }, [hostConfigured, provider, miniMaxRegion, usesLocalSystem, voiceSearch, pickedVoice]);

  const chooseDeviceProvider = (next: RemoteVoiceProvider) => {
    setRemoteVoiceProvider(next);
    setDeviceProvider(next);
    setError(null);
  };

  const chooseVoice = (voiceId: string) => {
    if (usesLocalSystem) {
      setRemoteSystemVoice(bot.id, voiceId);
      setDeviceVoice(voiceId);
      return;
    }
    currentBot.current = { id: bot.id, voice: voiceId };
    onPatch({ voice: voiceId });
  };

  // An add that settles after the bot or the provider changed belongs to neither: it must not set this voice.
  useEffect(() => {
    addGeneration.current += 1;
    setAddingVoice(null);
    setAddError(null);
  }, [bot.id, provider]);

  const pickVoice = (voice: PickerVoice) => {
    setAddError(null);
    if (!voice.publicOwnerId) return chooseVoice(voice.id);
    const generation = ++addGeneration.current;
    const current = () => generation === addGeneration.current;
    setAddingVoice(voice);
    api("/api/tts/voices/add", {
      method: "POST",
      body: JSON.stringify({ publicOwnerId: voice.publicOwnerId, voiceId: voice.id, name: voice.label }),
    })
      .then((r: { voiceId: string }) => current() && chooseVoice(r.voiceId))
      .catch((e: Error) => current() && setAddError(e.message))
      .finally(() => current() && setAddingVoice(null));
  };

  const setProvider = (next: NonNullable<NonNullable<ConfigStatus["tts"]>["provider"]>) => {
    if (next === provider || switching || (next === "system" && !systemVoicesAvailable)) return;
    setSwitching(true);
    setKeyDraft({ provider: null, value: "" });
    setError(null);
    api("/api/config", { method: "PUT", body: JSON.stringify({ tts: { provider: next } }) })
      .then((status: ConfigStatus) => {
        if (next === "openai" && currentBot.current.id === bot.id && !OPENAI_VOICES.some((voice) => voice === currentBot.current.voice)) {
          onPatch({ voice: DEFAULT_OPENAI_VOICE });
        }
        if (next === "deepseek" && currentBot.current.id === bot.id && !DEEPSEEK_VOICES.some((voice) => voice === currentBot.current.voice)) {
          onPatch({ voice: DEFAULT_DEEPSEEK_VOICE });
        }
        dispatch({ type: "configStatus", config: status });
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setSwitching(false));
  };

  const onEnter = (event: KeyboardEvent<HTMLInputElement>, go: () => void) => {
    if (event.nativeEvent && imeComposing(event.nativeEvent)) return;
    if (event.key === "Enter") go();
  };

  const saveKey = () => {
    const nextKey = key.trim();
    if (!nextKey || !cloudProvider || keyDraft.provider !== cloudProvider.id) return Promise.resolve();
    setSaving(true);
    setError(null);
    const request = window.ogb?.setCredential
      ? window.ogb.setCredential(cloudProvider.credential, nextKey)
      : api("/api/config", {
          method: "PUT",
          body: JSON.stringify({ tts: { [cloudProvider.configField]: nextKey } }),
        });
    return request
      .then((status: ConfigStatus) => {
        dispatch({ type: "configStatus", config: status });
        setKeyDraft({ provider: null, value: "" });
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setSaving(false));
  };

  const saveServer = () => {
    const savedUrl = tts?.baseUrl?.trim() ?? "";
    const next = serverUrl.trim();
    if (savingServer || (!next && !savedUrl)) return Promise.resolve();
    if (next && !/^https?:\/\//i.test(next)) {
      setError(t("voice.serverAddressError"));
      return Promise.resolve();
    }
    setSavingServer(true);
    setError(null);
    return api("/api/config", { method: "PUT", body: JSON.stringify({ tts: { baseUrl: next, model: model.trim() } }) })
      .then((status: ConfigStatus) => dispatch({ type: "configStatus", config: status }))
      .catch((e: Error) => setError(e.message))
      .finally(() => setSavingServer(false));
  };

  const saveFishModel = (fishModel: FishTtsModel) => {
    if (fishModel === tts?.fishModel || savingFishModel) return;
    setSavingFishModel(true);
    setError(null);
    api("/api/config", { method: "PUT", body: JSON.stringify({ tts: { fishModel } }) })
      .then((status: ConfigStatus) => dispatch({ type: "configStatus", config: status }))
      .catch((e: Error) => setError(e.message))
      .finally(() => setSavingFishModel(false));
  };

  if (!tts) return null;

  const selectedVoice = usesLocalSystem ? deviceVoice : provider === "minimax" ? (miniMaxVoiceValue(bot.voice, miniMaxRegion) ? bot.voice ?? "" : "") : (!isMiniMaxVoice(bot.voice) ? bot.voice ?? "" : "");
  const ready = usesLocalSystem || (hostConfigured && Boolean(selectedVoice || tts.voice || tts.ready));
  const selectedDescription = voices.find((voice) => voice.id === selectedVoice)?.description;
  const displayVoices = provider === "minimax" && !usesLocalSystem && selectedVoice && !voices.some((voice) => voice.id === selectedVoice)
    ? [{ id: selectedVoice, label: miniMaxVoiceValue(selectedVoice, miniMaxRegion) ?? selectedVoice }, ...voices] : voices;
  const providerName = cloudProvider?.name ?? (provider === "xai" ? "Grok" : provider === "chatterbox" ? "Chatterbox" : provider === "deepseek" ? "DeepSeek" : builtInLabel);
  const everyReply = bot.voiceNoteEveryReply ?? tts?.everyReply === true;

  return (
    <div className="rounded-xl bg-card p-4">
      <div className="text-[15px] font-medium text-ink">{t("voice.title")}</div>
      <div className="mt-0.5 text-[13px] text-ink-secondary">
        {localMacClient
          ? t("voice.macChoice")
          : workspaceConfigurationLocked
            ? t("voice.agentChoice")
            : <>{t("voice.description")}
              {provider === "system"
                ? systemVoicesAvailable
                  ? ` ${t(windowsVoices ? "voice.windowsInstalled" : "voice.macInstalled")}`
                  : ` ${t("voice.macUnavailable")}`
                : provider === "xai"
                  ? ` ${t("voice.grok.sharedKey")}`
                : provider === "deepseek"
                  ? ` ${t("voice.deepseek.sharedKey")}`
                : provider === "chatterbox"
                  ? ` ${t("voice.chatterboxShared")}`
                  : ` ${t("voice.providerShared", { provider: cloudProvider?.name ?? t("voice.provider") })}`}</>}
      </div>

      {localMacClient && (
        <div className="mt-4">
          <div className="mb-2 text-[13px] text-ink-secondary">{t("voice.macOutput")}</div>
          <div className="inline-flex rounded-xl bg-inset p-1" role="radiogroup" aria-label={t("voice.macOutput")}>
            {([
              { value: "system", label: t("voice.macBuiltIn"), available: true },
              { value: "host", label: hostProviderLabel, available: hostConfigured },
            ] as const).map((option) => (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={deviceProvider === option.value}
                disabled={!option.available}
                title={!option.available ? t("voice.hostNotConfigured") : undefined}
                onClick={() => chooseDeviceProvider(option.value)}
                className={cn(
                  "rounded-lg px-3.5 py-1.5 text-[13px] transition-colors disabled:opacity-50",
                  deviceProvider === option.value ? "bg-raised text-ink shadow" : "text-ink-secondary hover:text-ink",
                )}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {!workspaceConfigurationLocked && (
        <div className="mt-4">
          <div className="mb-2 text-[13px] text-ink-secondary">{t("voice.engine")}</div>
          <div className="grid grid-cols-4 gap-1 rounded-xl bg-inset p-1" role="radiogroup" aria-label={t("voice.engine")}>
            {([
              { value: "elevenlabs", label: t("voice.elevenlabs.label"), available: true, span: "col-span-1" },
              { value: "fish", label: t("voice.fish.label"), available: true, span: "col-span-1" },
              { value: "openai", label: "OpenAI", available: true, span: "col-span-1" },
              { value: "xai", label: t("voice.grok.label"), available: true, span: "col-span-1" },
              { value: "gemini", label: "Gemini", available: true, span: "col-span-1" },
              { value: "system", label: builtInLabel, available: systemVoicesAvailable, span: "col-span-1" },
              { value: "chatterbox", label: t("voice.chatterboxLocal"), available: true, span: "col-span-1" },
              { value: "deepseek", label: "DeepSeek", available: true, span: "col-span-1" },
              { value: "cartesia", label: "Cartesia", available: true, span: "col-span-1" },
              { value: "minimax", label: "MiniMax", available: true, span: "col-span-1" },
            ] as const).map((option) => (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={provider === option.value}
                disabled={switching || !option.available}
                title={!option.available ? t("voice.builtInPlatforms") : undefined}
                onClick={() => setProvider(option.value)}
                className={cn(
                  "min-w-0 rounded-lg px-2 py-1.5 text-[13px] leading-tight transition-colors disabled:opacity-50",
                  option.span,
                  provider === option.value ? "bg-raised text-ink shadow" : "text-ink-secondary hover:text-ink",
                )}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {!workspaceConfigurationLocked && provider === "minimax" && (
        <div className="mt-4 space-y-2">
          <label className="block text-[13px] text-ink-secondary">
            {t("voice.minimax.region")}
            <Select value={miniMaxRegion} className="mt-1 w-full" onChange={(event) => {
              setKeyDraft({ provider: null, value: "" });
              void api("/api/config", { method: "PUT", body: JSON.stringify({ tts: { minimaxRegion: event.target.value as MiniMaxRegion } }) })
                .then((status: ConfigStatus) => dispatch({ type: "configStatus", config: status })).catch((error: Error) => setError(error.message));
            }}>
              <option value="global">{t("voice.minimax.global")}</option>
              <option value="cn">{t("voice.minimax.cn")}</option>
            </Select>
          </label>
          <label className="block text-[13px] text-ink-secondary">
            {t("voice.minimax.model")}
            <Select value={tts.minimaxModel || DEFAULT_MINIMAX_MODEL} className="mt-1 w-full" onChange={(event) => {
              void api("/api/config", { method: "PUT", body: JSON.stringify({ tts: { minimaxModel: event.target.value } }) })
                .then((status: ConfigStatus) => dispatch({ type: "configStatus", config: status })).catch((error: Error) => setError(error.message));
            }}>
              {tts.minimaxModel && !MINIMAX_TTS_MODELS.some((value) => value === tts.minimaxModel) && <option value={tts.minimaxModel}>{tts.minimaxModel}</option>}
              {MINIMAX_TTS_MODELS.map((value) => <option key={value} value={value}>{value}</option>)}
            </Select>
          </label>
        </div>
      )}

      {!workspaceConfigurationLocked && cloudProvider && (
        <div className="mt-4">
        <div className="mb-1.5 flex items-center gap-2 text-[13px] text-ink-secondary">
          <span className={cn("size-1.5 rounded-full", configured ? "bg-success" : "bg-raised-hover")} />
          <span>{t("voice.providerKey", { provider: cloudProvider.name })}</span>
          {configured && <span className="text-[11px] text-success">{included ? t("keys.includedWithCloudPro") : t("voice.connected")}</span>}
        </div>
        <div className="flex gap-2">
          <input
            type="password"
            value={key}
            onChange={(e) => setKeyDraft({ provider: cloudProvider.id, value: e.target.value })}
            onKeyDown={(e) => onEnter(e, () => { if (key.trim()) void saveKey(); })}
            placeholder={configured && !included ? t("voice.keySavedPlaceholder") : cloudProvider.placeholder}
            aria-label={t("voice.keyLabel", { name: cloudProvider.name })}
            autoComplete="off"
            className="w-full rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[13px] text-ink placeholder:text-ink-secondary focus:outline-none"
          />
          <button
            onClick={() => void saveKey()}
            disabled={saving || !key.trim()}
            className="flex w-[72px] shrink-0 items-center justify-center gap-1.5 rounded-lg bg-control py-2 text-[13px] text-ink hover:bg-raised-hover disabled:cursor-not-allowed disabled:opacity-50"
          >
            {saving ? <Loader2 size={13} className="animate-spin" /> : <><Check size={13} />{t("common.save")}</>}
          </button>
        </div>
        {!configured && (
          <a
            href={cloudProvider.keyUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-1.5 inline-block text-[12px] font-medium text-accent hover:underline"
          >
            {t("voice.getKey", { provider: cloudProvider.name })}
          </a>
        )}
        </div>
      )}

      {!workspaceConfigurationLocked && provider === "fish" && (
        <div className="mt-4">
          <div className="mb-1.5 text-[13px] text-ink-secondary">{t("voice.fish.model")}</div>
          <Select
            value={tts.fishModel ?? "s2.1-pro"}
            onChange={(e) => saveFishModel(e.target.value as FishTtsModel)}
            disabled={savingFishModel}
            aria-label={t("voice.fish.model")}
            className="w-full"
          >
            {FISH_TTS_MODELS.map((model) => (
              <option key={model} value={model}>
                {t(fishModelLabel[model])}
              </option>
            ))}
          </Select>
          <div className="mt-1.5 text-[12px] leading-relaxed text-ink-secondary">{t("voice.fish.modelHint")}</div>
        </div>
      )}

      {provider === "openai" && (
        <div className="mt-4 space-y-1.5 text-[13px] leading-relaxed text-ink-secondary">
          <p>{t("voice.openai.description")}</p>
          {!hostConfigured && <p>{t("voice.openai.missingKey")} <KeysLink id="openai" /></p>}
        </div>
      )}

      {provider === "deepseek" && (
        <div className="mt-4 space-y-1.5 text-[13px] leading-relaxed text-ink-secondary">
          <p>{t("voice.deepseek.description")}</p>
          {!hostConfigured && <p>{t("voice.deepseek.missingKey")} <KeysLink id="deepseek" /></p>}
        </div>
      )}

      {provider === "xai" && (
        <p className="mt-4 text-[13px] text-ink-secondary">
          {hostConfigured ? t("voice.grok.ready") : <>{t("voice.grok.missingKey")} <KeysLink id="xai" /></>}
        </p>
      )}

      {!workspaceConfigurationLocked && provider === "chatterbox" && (
        <div className="mt-4">
        <div className="mb-1.5 flex items-center gap-2 text-[13px] text-ink-secondary">
          <span className={cn("size-1.5 rounded-full", configured ? "bg-success" : "bg-raised-hover")} />
          <span>{t("voice.chatterboxServer")}</span>
          {configured && <span className="text-[11px] text-success">{t("common.saved")}</span>}
        </div>
        <div className="flex gap-2">
          <input
            type="url"
            value={serverUrl}
            onChange={(e) => setServerUrl(e.target.value)}
            onKeyDown={(e) => onEnter(e, () => { void saveServer(); })}
            placeholder="http://127.0.0.1:4123"
            aria-label={t("voice.chatterboxAddress")}
            autoComplete="off"
            spellCheck={false}
            className="w-full rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[13px] text-ink placeholder:text-ink-secondary focus:outline-none"
          />
          <button
            onClick={() => void saveServer()}
            disabled={savingServer || (!serverUrl.trim() && !tts?.baseUrl?.trim())}
            className="flex w-[72px] shrink-0 items-center justify-center gap-1.5 rounded-lg bg-control py-2 text-[13px] text-ink hover:bg-raised-hover disabled:cursor-not-allowed disabled:opacity-50"
          >
            {savingServer ? <Loader2 size={13} className="animate-spin" /> : <><Check size={13} />{t("common.save")}</>}
          </button>
        </div>
        <input
          type="text"
          value={model}
          onChange={(e) => setModel(e.target.value)}
          onKeyDown={(e) => onEnter(e, () => { void saveServer(); })}
          placeholder={t("voice.chatterboxModelPlaceholder")}
          aria-label={t("voice.chatterboxModel")}
          autoComplete="off"
          spellCheck={false}
          className="mt-2 w-full rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[13px] text-ink placeholder:text-ink-secondary focus:outline-none"
        />
        <div className="mt-1.5 text-[12px] leading-relaxed text-ink-secondary">
          {t("voice.chatterboxHelp")}{" "}
          <a
            href="https://github.com/resemble-ai/chatterbox"
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-accent hover:underline"
          >
            {t("voice.chatterboxHowTo")}
          </a>
        </div>
        </div>
      )}

      {!workspaceConfigurationLocked && provider === "gemini" && (
        <label className="mt-4 block text-[13px] text-ink-secondary">
          {t("voice.gemini.model")}
          <Select value={tts.model || "gemini-3.8-flash-lite-tts"} className="mt-2 w-full" onChange={(event) => {
            void api("/api/config", { method: "PUT", body: JSON.stringify({ tts: { model: event.target.value } }) })
              .then((status: ConfigStatus) => dispatch({ type: "configStatus", config: status }))
              .catch((error: Error) => setError(error.message));
          }}>
            <option value="gemini-3.8-flash-lite-tts">Gemini 3.8 Flash-Lite TTS</option>
            <option value="gemini-3.8-flash-tts">Gemini 3.8 Flash TTS</option>
          </Select>
        </label>
      )}

      {configured && (
        <div className="mt-4">
          <div className="mb-1.5 text-[13px] text-ink-secondary">{t("voice.title")}</div>
          <div className="flex gap-2">
            {searchable ? (
              <VoicePicker
                key={provider === "minimax" ? `minimax:${miniMaxRegion}` : provider}
                value={selectedVoice}
                voices={provider === "gemini" ? voices.filter((voice) => voice.label.toLowerCase().includes(voiceQuery.trim().toLowerCase())) : displayVoices}
                loading={loadingVoices || (provider !== "gemini" && voiceQuery.trim() !== searchedQuery)}
                query={voiceQuery}
                onQuery={setVoiceQuery}
                onPick={pickVoice}
                pending={addingVoice ?? undefined}
                defaultLabel={tts.voice ? t("voice.yourVoice", { provider: providerName }) : t("voice.pick")}
                ariaLabel={t("voice.pickerLabel", { name: bot.name })}
              />
            ) : (
              <Select
                value={selectedVoice}
                onChange={(e) => chooseVoice(e.target.value)}
                aria-label={t("voice.pickerLabel", { name: bot.name })}
                data-voice-picker
                className="w-full"
              >
                <option value="">
                  {loadingVoices
                    ? t("voice.loading")
                    : usesLocalSystem
                      ? t("voice.macDefault")
                      : tts.voice
                        ? t("voice.yourVoice", { provider: providerName })
                        : t("voice.pick")}
                </option>
                {selectedVoice && !voices.some((voice) => voice.id === selectedVoice) && (
                  <option value={selectedVoice}>{t("voice.current")}</option>
                )}
                {voices.map((v) => (
                  <option key={v.id} value={v.id}>
                    {provider !== "deepseek" ? v.label : v.id === "stella" ? t("voice.deepseek.stella") : v.id === "tide" ? t("voice.deepseek.tide") : v.label}
                  </option>
                ))}
              </Select>
            )}
            <button
              onClick={() => void speaker.speak(t("voice.sample"), { voiceId: bot.voice, botId: bot.id, playbackRate: bot.voicePlaybackRate ?? tts?.playbackRate ?? 1 })}
              disabled={!ready || preparingSample}
              aria-busy={preparingSample}
              title={ready ? t("voice.hear") : t("voice.pickFirst")}
              aria-label={t("voice.hear")}
              className="flex w-[72px] shrink-0 items-center justify-center gap-1.5 rounded-lg bg-control py-2 text-[13px] text-ink hover:bg-raised-hover disabled:cursor-not-allowed disabled:opacity-50"
            >
              {preparingSample ? <Loader2 size={14} className="animate-spin" /> : <Volume2 size={14} />} {t("voice.try")}
            </button>
          </div>
          {addError && <div role="alert" className="mt-1.5 text-[12px] text-danger">{addError}</div>}
          {!searchable && selectedDescription && (
            <div className="mt-1.5 text-[12px] leading-relaxed text-ink-secondary">{selectedDescription}</div>
          )}
          {!usesLocalSystem && provider === "minimax" && (
            <div className="mt-2 flex gap-2">
              <input value={miniMaxVoiceDraft} onChange={(event) => setMiniMaxVoiceDraft(event.target.value)}
                placeholder={t("voice.minimax.voiceId")} aria-label={t("voice.minimax.voiceId")}
                className="w-full rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[13px] text-ink"
                onKeyDown={(event) => onEnter(event, () => { if (miniMaxVoiceDraft.trim()) chooseVoice(miniMaxVoiceId(miniMaxRegion, miniMaxVoiceDraft)); })} />
              <button type="button" className="ui-button ui-button-sm" disabled={!miniMaxVoiceDraft.trim()}
                onClick={() => { chooseVoice(miniMaxVoiceId(miniMaxRegion, miniMaxVoiceDraft)); setMiniMaxVoiceDraft(""); }}>{t("common.save")}</button>
            </div>
          )}
          {!usesLocalSystem && (selectedVoice || tts.voice) && (
            <div data-voice-whose className="mt-1.5 text-[12px] leading-relaxed text-ink-secondary">
              {selectedVoice ? t("voice.usesOwn") : t("voice.usesYours", { provider: providerName })}
            </div>
          )}
        </div>
      )}

      <div className="mt-4 flex items-center justify-between gap-4 border-t border-hairline/40 pt-4">
        <div>
          <div className="text-[13px] font-medium text-ink">{t("voice.readReplies")}</div>
          <div className="mt-0.5 text-[12px] leading-relaxed text-ink-secondary">
            {t("voice.readRepliesHelp")}
          </div>
        </div>
        <Switch
          checked={Boolean(bot.speakReplies)}
          aria-label={t("voice.readReplies")}
          onClick={() => onPatch({ speakReplies: !bot.speakReplies })}
        />
      </div>

      <div className="mt-4 flex items-center justify-between gap-4">
        <div>
          <div className="text-[13px] font-medium text-ink">{t("voice.notes")}</div>
          <div className="mt-0.5 text-[12px] leading-relaxed text-ink-secondary">
            {t("voice.notesHelp")}
          </div>
        </div>
        <Switch
          checked={bot.voiceNotes !== false}
          aria-label={t("voice.notes")}
          onClick={() => onPatch({ voiceNotes: bot.voiceNotes === false })}
        />
      </div>

      {(advanced || bot.voicePlaybackRate !== undefined) && <div data-bot-voice-playback-rate className="mt-4 flex items-center justify-between gap-4">
        <div className="min-w-0">
          <div className="text-[13px] font-medium text-ink">{t("voice.playbackRate")}</div>
          <div className="mt-0.5 text-[12px] leading-relaxed text-ink-secondary">{t("voice.playbackRate.botHelp")}</div>
        </div>
        <Select size="sm" aria-label={t("voice.playbackRate")} value={String(bot.voicePlaybackRate ?? "")}
          onChange={(event) => onPatch({ voicePlaybackRate: event.target.value ? Number(event.target.value) : null })}>
          <option value="">{t("voice.playbackRate.default")}</option>
          {VOICE_PLAYBACK_RATES.map((rate) => <option key={rate} value={rate}>{rate}×</option>)}
        </Select>
      </div>}

      <div data-voice-every-reply className="mt-4 flex items-center justify-between gap-4">
        <div>
          <div className="text-[13px] font-medium text-ink">{t("voice.everyReply")}</div>
          <div className="mt-0.5 text-[12px] leading-relaxed text-ink-secondary">
            {bot.voiceNoteEveryReply == null
              ? t(tts?.everyReply ? "voice.everyReply.followsOn" : "voice.everyReply.followsOff")
              : <>{t("voice.everyReply.own")}{" "}
                  <button type="button" className="font-medium text-accent hover:underline" onClick={() => onPatch({ voiceNoteEveryReply: null })}>
                    {t("voice.everyReply.follow")}
                  </button></>}
          </div>
        </div>
        <Switch checked={everyReply} aria-label={t("voice.everyReply")} onClick={() => onPatch({ voiceNoteEveryReply: !everyReply })} />
      </div>

      {error && <div role="alert" className="mt-2 text-[12px] text-danger">{error}</div>}
    </div>
  );
}
