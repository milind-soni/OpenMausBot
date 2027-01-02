import { useContext, useEffect, useState } from "react";
import { api, type ConfigStatus } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { cn } from "@/lib/cn";
import { desktopCapabilitiesNow } from "@/lib/desktop";
import { intlLocale, t } from "@/lib/i18n";
import { openaiCompatChosen, openaiCompatEffective, openaiCompatSttConfigured, ownElevenLabsKey, pageRecords, scribeChosen, speechCapabilities } from "@/lib/speech";
import { desktopStore } from "./keys/key-save";
import { KEY_FIELD } from "./keys/KeyRow";
import { Select } from "./Select";
import { SettingRow, SettingsLook, Switch } from "./SettingsPrimitives";

/** Languages offered for Scribe / OpenAI-compatible STT (ISO 639-1); "" lets the service detect the language itself. */
export const HEAR_LANGUAGES = [
  "ar", "bn", "zh", "cs", "da", "nl", "en", "fi", "fr", "de", "el", "he", "hi", "hu", "id", "it", "ja", "ko", "ms",
  "no", "fa", "pl", "pt", "ro", "ru", "es", "sv", "th", "tr", "uk", "ur", "vi",
] as const;

/** The picker's languages, plus the saved code when it is one the list does not offer, so the picker never shows "automatic" for it. */
export function languageOptions(saved = ""): Array<{ code: string; name: string }> {
  let names: Intl.DisplayNames | null = null;
  try {
    names = new Intl.DisplayNames([intlLocale()], { type: "language" });
  } catch {
    // Without display names the codes themselves are shown.
  }
  const codes: readonly string[] = saved && !(HEAR_LANGUAGES as readonly string[]).includes(saved) ? [...HEAR_LANGUAGES, saved] : HEAR_LANGUAGES;
  return codes.map((code) => ({ code, name: names?.of(code) ?? code })).sort((a, b) => a.name.localeCompare(b.name, intlLocale()));
}

function sttOrigin(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** True when the STT base URL points at OpenAI's API host, whose default model is gpt-transcribe. */
export function isOpenAiSttUrl(baseUrl: string): boolean {
  const trimmed = baseUrl.trim();
  if (!trimmed) return false;
  try {
    const { protocol, hostname } = new URL(trimmed);
    return (protocol === "http:" || protocol === "https:") && hostname.toLowerCase().replace(/\.$/, "") === "api.openai.com";
  } catch {
    return false;
  }
}

/** True when a Bearer API key would be sent over unencrypted http:// to a non-loopback host. */
export function isInsecureRemoteSttKey(baseUrl: string, hasKey: boolean): boolean {
  if (!hasKey) return false;
  const trimmed = baseUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:") return false;
    const host = parsed.hostname.toLowerCase();
    return host !== "localhost" && host !== "127.0.0.1" && host !== "::1" && host !== "[::1]" && !/^127\.\d+\.\d+\.\d+$/.test(host);
  } catch {
    return false;
  }
}

type HearingPatch = {
  hearWith?: "device" | "elevenlabs" | "openaiCompat";
  hearLanguage?: string;
  sttBaseUrl?: string;
  sttModel?: string;
  sttKey?: string;
};

/** OpenAI-compatible STT server configuration panel (base URL, model, optional write-only API key).
 * Routes key saves and removals through the desktop encrypted store when available, falling back to /api/config otherwise. */
export function SpeechToTextServerPanel() {
  const { compatConfigured, compatOn, savedUrl, savedModel, keyConfigured } = useStoreSelector((s) => ({
    compatConfigured: openaiCompatSttConfigured(s.config),
    compatOn: openaiCompatChosen(s.config),
    savedUrl: s.config?.tts?.sttBaseUrl ?? "",
    savedModel: s.config?.tts?.sttModel ?? "",
    keyConfigured: Boolean(s.config?.tts?.sttKeyConfigured),
  }), sameFields);
  const dispatch = useStoreDispatch();
  const [urlDraft, setUrlDraft] = useState(savedUrl);
  const [modelDraft, setModelDraft] = useState(savedModel);
  const [keyDraft, setKeyDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { setUrlDraft(savedUrl); }, [savedUrl]);
  useEffect(() => { setModelDraft(savedModel); }, [savedModel]);

  const saveCompatServer = async () => {
    const nextUrl = urlDraft.trim();
    const nextKey = keyDraft.trim();
    if ((nextUrl && !/^https?:\/\//i.test(nextUrl)) || (nextKey && !nextUrl)) {
      setError(t("voice.serverAddressError"));
      return;
    }
    const nextModel = modelDraft.trim();
    const store = desktopStore("sttApiKey");
    const previousOrigin = sttOrigin(savedUrl);
    const originChanged = previousOrigin !== null && sttOrigin(nextUrl) !== previousOrigin;
    setSaving(true);
    setError(null);
    try {
      const patch: HearingPatch = { sttBaseUrl: nextUrl, sttModel: nextModel };
      if (!nextUrl && compatOn) patch.hearWith = "device";
      if (nextKey && !store) patch.sttKey = nextKey;
      let status: ConfigStatus = await api("/api/config", { method: "PUT", body: JSON.stringify({ tts: patch }) });
      if (store) {
        if (nextKey) status = await store(nextKey, { sttBaseUrl: nextUrl });
        else if (originChanged && keyConfigured) status = await store("");
      }
      dispatch({ type: "configStatus", config: status });
      if (nextKey) setKeyDraft("");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  };

  const clearCompatServer = async () => {
    const store = desktopStore("sttApiKey");
    setSaving(true);
    setError(null);
    try {
      const patch: HearingPatch = { sttBaseUrl: "", sttModel: "" };
      if (!store) patch.sttKey = "";
      if (compatOn) patch.hearWith = "device";
      let status: ConfigStatus = await api("/api/config", { method: "PUT", body: JSON.stringify({ tts: patch }) });
      if (store && keyConfigured) status = await store("");
      dispatch({ type: "configStatus", config: status });
      setUrlDraft("");
      setModelDraft("");
      setKeyDraft("");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  };

  const removeCompatKey = async () => {
    const store = desktopStore("sttApiKey");
    setSaving(true);
    setError(null);
    try {
      const status: ConfigStatus = store
        ? await store("")
        : await api("/api/config", { method: "PUT", body: JSON.stringify({ tts: { sttKey: "" } }) });
      dispatch({ type: "configStatus", config: status });
      setKeyDraft("");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  };

  const dirty = urlDraft.trim() !== savedUrl || modelDraft.trim() !== savedModel || keyDraft.trim().length > 0;
  const effectiveHasKey = Boolean(keyDraft.trim()) || (keyConfigured && sttOrigin(urlDraft) === sttOrigin(savedUrl));
  const insecureHttpKey = isInsecureRemoteSttKey(urlDraft, effectiveHasKey);

  return (
    <div data-voice-stt-compat className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="url"
          value={urlDraft}
          onChange={(e) => { setError(null); setUrlDraft(e.target.value); }}
          onKeyDown={(e) => e.key === "Enter" && dirty && void saveCompatServer()}
          disabled={saving}
          placeholder={t("voice.stt.serverPlaceholder")}
          aria-label={t("voice.stt.server")}
          autoComplete="off"
          spellCheck={false}
          className={cn(KEY_FIELD, "w-auto min-w-[min(100%,15rem)] flex-[2]")}
        />
        <input
          type="text"
          value={modelDraft}
          onChange={(e) => { setError(null); setModelDraft(e.target.value); }}
          onKeyDown={(e) => e.key === "Enter" && dirty && void saveCompatServer()}
          disabled={saving}
          placeholder={isOpenAiSttUrl(urlDraft) ? "gpt-transcribe" : t("voice.stt.modelPlaceholder")}
          aria-label={t("voice.stt.model")}
          autoComplete="off"
          spellCheck={false}
          className={cn(KEY_FIELD, "w-auto min-w-[min(100%,9rem)] flex-1")}
        />
      </div>
      <p className="text-[12px] leading-4 text-ink-secondary">{t("voice.stt.modelHelp")}</p>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="password"
          value={keyDraft}
          onChange={(e) => { setError(null); setKeyDraft(e.target.value); }}
          onKeyDown={(e) => e.key === "Enter" && dirty && void saveCompatServer()}
          disabled={saving}
          placeholder={keyConfigured ? t("voice.stt.keySaved") : t("voice.stt.keyPlaceholder")}
          aria-label={t("voice.stt.key")}
          autoComplete="off"
          className={cn(KEY_FIELD, "w-auto min-w-[min(100%,14rem)] flex-1")}
        />
        <button type="button" onClick={() => void saveCompatServer()} disabled={saving || !dirty} className="ui-button shrink-0">
          {t("voice.stt.save")}
        </button>
        {keyConfigured && (
          <button type="button" onClick={() => void removeCompatKey()} disabled={saving} className="ui-button shrink-0">
            {t("voice.stt.removeKey")}
          </button>
        )}
        {compatConfigured && (
          <button type="button" onClick={() => void clearCompatServer()} disabled={saving} className="ui-button shrink-0">
            {t("voice.stt.clear")}
          </button>
        )}
      </div>
      {insecureHttpKey && <p role="status" className="text-[12px] leading-4 text-warning">{t("voice.stt.httpKeyWarning")}</p>}
      {error && <div role="alert" className="text-[12px] leading-4 text-danger">{error}</div>}
    </div>
  );
}

/** Switches for ElevenLabs Scribe and OpenAI-compatible STT hearing, plus a shared language hint. */
export function VoiceHearingSetting() {
  const { config, hasElevenKey, scribeOn, compatConfigured, compatOn, language } = useStoreSelector((s) => ({
    config: s.config,
    hasElevenKey: ownElevenLabsKey(s.config),
    scribeOn: scribeChosen(s.config),
    compatConfigured: openaiCompatSttConfigured(s.config),
    compatOn: openaiCompatChosen(s.config),
    language: s.config?.tts?.hearLanguage ?? "",
  }), sameFields);
  const dispatch = useStoreDispatch();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const settings = useContext(SettingsLook);

  if (!hasElevenKey && !compatConfigured) return null;

  const capabilities = speechCapabilities(desktopCapabilitiesNow(), config);
  const compatActive = compatOn || (pageRecords(capabilities, config) && openaiCompatEffective(config));

  const save = (tts: HearingPatch) => {
    setSaving(true);
    setError(null);
    api("/api/config", { method: "PUT", body: JSON.stringify({ tts }) })
      .then((status: ConfigStatus) => dispatch({ type: "configStatus", config: status }))
      .catch((failure: Error) => setError(failure.message))
      .finally(() => setSaving(false));
  };

  const elevenToggle = (
    <Switch
      checked={scribeOn}
      disabled={saving}
      aria-label={t("voice.hearWithEleven")}
      onClick={() => save({ hearWith: scribeOn ? "device" : "elevenlabs" })}
    />
  );

  const compatToggle = (
    <Switch
      checked={compatActive}
      disabled={saving || !compatConfigured}
      aria-label={t("voice.hearWithOpenAiCompat")}
      onClick={() => save({ hearWith: compatActive ? "device" : "openaiCompat" })}
    />
  );

  const showLanguage = scribeOn || compatActive;
  const languageHelpKey = scribeOn ? "voice.hearLanguage.help" : "voice.stt.languageHelp";
  const picker = (
    <Select size="sm" aria-label={t("voice.hearLanguage")} value={language} disabled={saving} onChange={(event) => save({ hearLanguage: event.target.value })}>
      <option value="">{t("voice.hearLanguage.auto")}</option>
      {languageOptions(language).map(({ code, name }) => <option key={code} value={code}>{name}</option>)}
    </Select>
  );

  const alert = error ? <span role="alert" className="text-danger">{error}</span> : undefined;

  if (settings) {
    return (
      <div data-voice-hearing className="contents">
        {hasElevenKey && (
          <SettingRow title={t("voice.hearWithEleven")} subtitle={t("voice.hearWithEleven.help")} leading={<span aria-hidden="true" />} message={alert}>
            {elevenToggle}
          </SettingRow>
        )}
        {compatConfigured && (
          <SettingRow title={t("voice.hearWithOpenAiCompat")} subtitle={t("voice.hearWithOpenAiCompat.help")} leading={<span aria-hidden="true" />} message={!hasElevenKey ? alert : undefined}>
            {compatToggle}
          </SettingRow>
        )}
        {showLanguage && (
          <SettingRow title={t("voice.hearLanguage")} subtitle={t(languageHelpKey)} leading={<span aria-hidden="true" />}>
            {picker}
          </SettingRow>
        )}
      </div>
    );
  }

  return (
    <div data-voice-hearing className="flex flex-col">
      {hasElevenKey && (
        <div className="flex items-center justify-between gap-4 px-3 py-2.5">
          <div className="min-w-0">
            <div className="text-[14px] font-medium leading-5 text-ink">{t("voice.hearWithEleven")}</div>
            <div className="mt-0.5 text-[12px] leading-4 text-ink-secondary">{t("voice.hearWithEleven.help")}</div>
          </div>
          {elevenToggle}
        </div>
      )}
      {compatConfigured && (
        <div className="flex items-center justify-between gap-4 px-3 py-2.5">
          <div className="min-w-0">
            <div className="text-[14px] font-medium leading-5 text-ink">{t("voice.hearWithOpenAiCompat")}</div>
            <div className="mt-0.5 text-[12px] leading-4 text-ink-secondary">{t("voice.hearWithOpenAiCompat.help")}</div>
          </div>
          {compatToggle}
        </div>
      )}
      {showLanguage && (
        <div className="flex items-center justify-between gap-4 px-3 py-2.5">
          <div className="min-w-0">
            <div className="text-[14px] font-medium leading-5 text-ink">{t("voice.hearLanguage")}</div>
            <div className="mt-0.5 text-[12px] leading-4 text-ink-secondary">{t(languageHelpKey)}</div>
          </div>
          {picker}
        </div>
      )}
      {error && <div role="alert" className="px-3 pb-2 text-[12px] text-danger">{error}</div>}
    </div>
  );
}
