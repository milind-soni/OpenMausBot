import { miniMaxVoiceId, miniMaxVoiceValue } from "../../shared/minimax-voice";
import { useContext, useEffect, useState, type ReactNode } from "react";
import { Loader2, Volume2 } from "lucide-react";
import { api, type ConfigStatus } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { speaker } from "@/lib/tts";
import { useSpeech } from "@/lib/tts/useSpeech";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import {
  botsWithOwnLiveVoice, botsWithOwnReadAloudVoice, defaultVoiceName, liveDefaultVoice, livePicksVoice, nameList,
} from "@/lib/voice-defaults";
import type { LiveProvider, LiveSettings } from "../../shared/wire";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { Select } from "./Select";
import { SettingRow, SettingsLook } from "./SettingsPrimitives";

type TtsProvider = NonNullable<NonNullable<ConfigStatus["tts"]>["provider"]>;

const LIVE_SERVICE: Record<LiveProvider, LocaleKey> = {
  openai: "call.live.provider.openai",
  azure: "call.live.provider.azure",
  fish: "call.live.provider.fish",
  gemini: "call.live.provider.gemini",
  elevenlabs: "call.live.provider.elevenlabs",
  custom: "call.live.provider.custom",
  codex: "call.live.provider.codex",
};

function ttsServiceName(provider: TtsProvider, windows: boolean): string {
  switch (provider) {
    case "elevenlabs": return t("voice.elevenlabs.label");
    case "fish": return t("voice.fish.label");
    case "xai": return t("voice.grok.label");
    case "chatterbox": return t("voice.chatterboxLocal");
    case "system": return t(windows ? "voice.windowsBuiltIn" : "voice.macBuiltIn");
    case "openai": return "OpenAI";
    case "gemini": return "Gemini";
    case "deepseek": return "DeepSeek";
    case "cartesia": return "Cartesia";
    case "minimax": return "MiniMax";
  }
}

function overridesLine(names: string[]): string {
  if (names.length === 0) return t("voice.defaults.noOverrides");
  const { shown, more } = nameList(names);
  return more > 0 ? t("voice.defaults.overridesMore", { names: shown, count: more }) : t("voice.defaults.overrides", { names: shown });
}

function Row({ data, title, subtitle, error, children }: { data: string; title: string; subtitle: ReactNode; error: string | null; children?: ReactNode }) {
  const settings = useContext(SettingsLook);
  const alert = error ? <span role="alert" className="text-danger">{error}</span> : undefined;
  if (settings) {
    return (
      <div {...{ [data]: "" }} className="contents">
        <SettingRow title={title} subtitle={subtitle} leading={<span aria-hidden="true" />} message={alert}>{children}</SettingRow>
      </div>
    );
  }
  return (
    <div {...{ [data]: "" }} className="flex items-center justify-between gap-4 px-3 py-2.5">
      <div className="min-w-0">
        <div className="flex items-center gap-1.5 text-[14px] font-medium leading-5 text-ink">{title}</div>
        <div className="mt-0.5 text-[12px] leading-4 text-ink-secondary">{subtitle}</div>
        {alert && <div className="mt-1 text-[12px]">{alert}</div>}
      </div>
      {children}
    </div>
  );
}

/** The read-aloud voice every bot without its own speaks in: replies read aloud, voice notes and Take turns calls. */
export function ReadAloudDefaultVoiceSetting() {
  const tts = useStoreSelector((state) => state.config?.tts);
  const bots = useStoreSelector((state) => state.bots);
  const dispatch = useStoreDispatch();
  const { capabilities } = useDesktopCapabilities();
  const speech = useSpeech();
  const [voices, setVoices] = useState<Array<{ id: string; label: string }>>([]);
  const [saving, setSaving] = useState(false);
  const [miniMaxVoiceDraft, setMiniMaxVoiceDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const configured = tts?.configured === true;
  const provider = tts?.provider ?? "elevenlabs";
  const current = tts?.voice ?? "";

  useEffect(() => {
    if (!configured) return setVoices([]);
    let alive = true;
    const query = (provider === "fish" || provider === "cartesia" || provider === "minimax") && current ? `?${new URLSearchParams({ current })}` : "";
    Promise.resolve(api<{ voices?: Array<{ id: string; label: string }> } | undefined>(`/api/tts/voices${query}`))
      .then((result) => { if (alive) setVoices(result?.voices ?? []); })
      .catch(() => { if (alive) setVoices([]); });
    return () => { alive = false; };
  }, [configured, provider, current, tts?.minimaxRegion]);

  if (!tts) return null;
  const service = ttsServiceName(provider, capabilities.host.platform === "win32");
  const own = botsWithOwnReadAloudVoice(bots).map((bot) => bot.name);
  const preparing = speech.status === "preparing" && !speech.botId && !speech.messageId;

  const save = (voice: string) => {
    setSaving(true);
    setError(null);
    api("/api/config", { method: "PUT", body: JSON.stringify({ tts: { voice } }) })
      .then((status: ConfigStatus) => dispatch({ type: "configStatus", config: status }))
      .catch((failure: Error) => setError(failure.message))
      .finally(() => setSaving(false));
  };

  const subtitle = configured
    ? <>{t("voice.defaults.readAloudHelp", { service })} {overridesLine(own)}</>
    : t("voice.defaults.readAloudSetUp");
  return (
    <Row data="data-voice-default-read-aloud" title={t("voice.defaults.readAloud")} subtitle={subtitle} error={error}>
      {configured && <div className="flex items-center gap-2">
        <Select size="sm" aria-label={t("voice.defaults.readAloud")} value={current} disabled={saving} onChange={(event) => save(event.target.value)}>
          <option value="">{t("voice.defaults.none")}</option>
          {current && !voices.some((voice) => voice.id === current) && <option value={current}>{provider === "minimax" ? miniMaxVoiceValue(current, tts.minimaxRegion ?? "global") ?? current : current}</option>}
          {voices.map((voice) => <option key={voice.id} value={voice.id}>{voice.label}</option>)}
        </Select>
        {provider === "minimax" && <>
          <input value={miniMaxVoiceDraft} onChange={(event) => setMiniMaxVoiceDraft(event.target.value)} placeholder={t("voice.minimax.voiceId")} aria-label={t("voice.minimax.voiceId")} className="w-32 rounded-lg bg-inset px-2 py-1 text-[13px]" />
          <button type="button" className="ui-button ui-button-sm" disabled={!miniMaxVoiceDraft.trim() || saving} onClick={() => { save(miniMaxVoiceId(tts.minimaxRegion ?? "global", miniMaxVoiceDraft)); setMiniMaxVoiceDraft(""); }}>{t("common.save")}</button>
        </>}
        <button type="button" aria-label={t("voice.defaults.hear", { name: defaultVoiceName(current, voices, service) })}
          title={t("voice.hear")} disabled={!current || preparing} aria-busy={preparing}
          onClick={() => void speaker.speak(t("voice.sample"), { voiceId: current, playbackRate: tts.playbackRate ?? 1 })}
          className="ui-button ui-button-sm flex items-center gap-1.5 disabled:cursor-not-allowed disabled:opacity-50">
          {preparing ? <Loader2 size={13} className="animate-spin" /> : <Volume2 size={13} />}{t("voice.try")}
        </button>
      </div>}
    </Row>
  );
}

/** The Live call voice every bot without its own speaks in. */
export function LiveDefaultVoiceSetting() {
  const config = useStoreSelector((state) => state.config);
  const bots = useStoreSelector((state) => state.bots);
  const dispatch = useStoreDispatch();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live: LiveSettings | undefined = config?.live;
  if (!live || !livePicksVoice(live.provider)) return null;
  const { voice, gemini, options } = liveDefaultVoice(live);
  const own = botsWithOwnLiveVoice(bots, gemini).map((bot) => bot.name);
  const service = t(LIVE_SERVICE[live.provider ?? "openai"]);

  const save = async (next: string) => {
    setSaving(true);
    setError(null);
    try {
      const body = await api<{ live: LiveSettings }>("/api/live/settings", { method: "PATCH", body: JSON.stringify(gemini ? { geminiVoice: next } : { voice: next }) });
      if (config) dispatch({ type: "configStatus", config: { ...config, live: body.live } });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Row data="data-voice-default-live" title={t("voice.defaults.live")} error={error}
      subtitle={<>{t("voice.defaults.liveHelp", { service })} {overridesLine(own)}</>}>
      <Select size="sm" aria-label={t("voice.defaults.live")} value={voice} disabled={saving} onChange={(event) => void save(event.target.value)}>
        {!options.some((option) => option.id === voice) && <option value={voice}>{voice}</option>}
        {options.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
      </Select>
    </Row>
  );
}
