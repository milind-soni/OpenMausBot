import { useContext, useEffect, useState } from "react";
import { AudioLines } from "lucide-react";
import { api, type ConfigStatus } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { cn } from "@/lib/cn";
import { intlLocale, t } from "@/lib/i18n";
import { openaiCompatChosen, openaiCompatSttConfigured, ownElevenLabsKey, scribeChosen } from "@/lib/speech";
import { KEY_CONTENT, KEY_FIELD } from "./keys/KeyRow";
import { Select } from "./Select";
import { SettingRow, SettingsLook, SettingsMark, Switch } from "./SettingsPrimitives";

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

type HearingPatch = {
  hearWith?: "device" | "elevenlabs" | "openaiCompat";
  hearLanguage?: string;
  sttBaseUrl?: string;
  sttModel?: string;
  sttKey?: string;
};

/** Server-side speech-to-text controls: OpenAI-compatible STT server (base URL, model, optional write-only API key)
 * and, when the person's own ElevenLabs key is saved, the Scribe switch, plus a shared language hint. */
export function VoiceHearingSetting() {
  const { hasElevenKey, scribeOn, compatConfigured, compatOn, savedUrl, savedModel, keyConfigured, language } = useStoreSelector((s) => ({
    hasElevenKey: ownElevenLabsKey(s.config),
    scribeOn: scribeChosen(s.config),
    compatConfigured: openaiCompatSttConfigured(s.config),
    compatOn: openaiCompatChosen(s.config),
    savedUrl: s.config?.tts?.sttBaseUrl ?? "",
    savedModel: s.config?.tts?.sttModel ?? "",
    keyConfigured: Boolean(s.config?.tts?.sttKeyConfigured),
    language: s.config?.tts?.hearLanguage ?? "",
  }), sameFields);
  const dispatch = useStoreDispatch();
  const [urlDraft, setUrlDraft] = useState(savedUrl);
  const [modelDraft, setModelDraft] = useState(savedModel);
  const [keyDraft, setKeyDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const settings = useContext(SettingsLook);

  useEffect(() => { setUrlDraft(savedUrl); }, [savedUrl]);
  useEffect(() => { setModelDraft(savedModel); }, [savedModel]);

  const save = (tts: HearingPatch, onSuccess?: () => void) => {
    setSaving(true);
    setError(null);
    api("/api/config", { method: "PUT", body: JSON.stringify({ tts }) })
      .then((status: ConfigStatus) => {
        dispatch({ type: "configStatus", config: status });
        onSuccess?.();
      })
      .catch((failure: Error) => setError(failure.message))
      .finally(() => setSaving(false));
  };

  const saveCompatServer = () => {
    const nextUrl = urlDraft.trim();
    if (nextUrl && !/^https?:\/\//i.test(nextUrl)) {
      setError(t("voice.serverAddressError"));
      return;
    }
    const patch: HearingPatch = {
      sttBaseUrl: nextUrl,
      sttModel: modelDraft.trim(),
    };
    const nextKey = keyDraft.trim();
    if (nextKey) patch.sttKey = nextKey;
    if (!nextUrl && compatOn) patch.hearWith = "device";
    save(patch, () => { if (nextKey) setKeyDraft(""); });
  };

  const clearCompatServer = () => {
    const patch: HearingPatch = { sttBaseUrl: "", sttModel: "", sttKey: "" };
    if (compatOn) patch.hearWith = "device";
    save(patch, () => { setUrlDraft(""); setModelDraft(""); setKeyDraft(""); });
  };

  const removeCompatKey = () => {
    save({ sttKey: "" }, () => setKeyDraft(""));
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
      checked={compatOn}
      disabled={saving || !compatConfigured}
      aria-label={t("voice.hearWithOpenAiCompat")}
      onClick={() => save({ hearWith: compatOn ? "device" : "openaiCompat" })}
    />
  );

  const showLanguage = scribeOn || compatOn || compatConfigured;
  const languageHelpKey = scribeOn ? "voice.hearLanguage.help" : "voice.stt.languageHelp";
  const picker = (
    <Select size="sm" aria-label={t("voice.hearLanguage")} value={language} disabled={saving} onChange={(event) => save({ hearLanguage: event.target.value })}>
      <option value="">{t("voice.hearLanguage.auto")}</option>
      {languageOptions(language).map(({ code, name }) => <option key={code} value={code}>{name}</option>)}
    </Select>
  );

  const dirty = urlDraft.trim() !== savedUrl || modelDraft.trim() !== savedModel || keyDraft.trim().length > 0;

  const compatForm = (
    <div data-voice-stt-compat className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="url"
          value={urlDraft}
          onChange={(e) => { setError(null); setUrlDraft(e.target.value); }}
          onKeyDown={(e) => e.key === "Enter" && saveCompatServer()}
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
          onKeyDown={(e) => e.key === "Enter" && saveCompatServer()}
          disabled={saving}
          placeholder={t("voice.stt.modelPlaceholder")}
          aria-label={t("voice.stt.model")}
          autoComplete="off"
          spellCheck={false}
          className={cn(KEY_FIELD, "w-auto min-w-[min(100%,9rem)] flex-1")}
        />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="password"
          value={keyDraft}
          onChange={(e) => { setError(null); setKeyDraft(e.target.value); }}
          onKeyDown={(e) => e.key === "Enter" && saveCompatServer()}
          disabled={saving}
          placeholder={keyConfigured ? t("voice.stt.keySaved") : t("voice.stt.keyPlaceholder")}
          aria-label={t("voice.stt.key")}
          autoComplete="off"
          className={cn(KEY_FIELD, "w-auto min-w-[min(100%,14rem)] flex-1")}
        />
        <button type="button" onClick={saveCompatServer} disabled={saving || !dirty} className="ui-button shrink-0">
          {t("voice.stt.save")}
        </button>
        {keyConfigured && (
          <button type="button" onClick={removeCompatKey} disabled={saving} className="ui-button shrink-0">
            {t("voice.stt.removeKey")}
          </button>
        )}
        {compatConfigured && (
          <button type="button" onClick={clearCompatServer} disabled={saving} className="ui-button shrink-0">
            {t("voice.stt.clear")}
          </button>
        )}
      </div>
    </div>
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
        <SettingRow
          title={t("voice.stt.server")}
          subtitle={t("voice.stt.server.help")}
          leading={<SettingsMark><AudioLines size={16} aria-hidden="true" className="shrink-0 text-ink-tertiary" /></SettingsMark>}
          message={!hasElevenKey ? alert : undefined}
          className="pb-2"
        >
          {null}
        </SettingRow>
        <div className="px-4 pb-3">
          <div className={KEY_CONTENT}>{compatForm}</div>
        </div>
        {compatConfigured && (
          <SettingRow title={t("voice.hearWithOpenAiCompat")} subtitle={t("voice.hearWithOpenAiCompat.help")} leading={<span aria-hidden="true" />}>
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
      <div className="flex flex-col gap-1.5 px-3 py-2.5">
        <div className="flex items-center gap-3">
          <span className="flex size-8 shrink-0 items-center justify-center">
            <SettingsMark><AudioLines size={16} aria-hidden="true" className="shrink-0 text-ink-tertiary" /></SettingsMark>
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-medium leading-5 text-ink">{t("voice.stt.server")}</div>
            <div className="mt-0.5 text-[12px] leading-4 text-ink-secondary">{t("voice.stt.server.help")}</div>
          </div>
        </div>
        <div className={KEY_CONTENT}>{compatForm}</div>
        {error && <div role="alert" className={cn(KEY_CONTENT, "text-[12px] text-danger")}>{error}</div>}
      </div>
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
    </div>
  );
}
