import { useContext, useState } from "react";
import { api, type ConfigStatus } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { t } from "@/lib/i18n";
import { SettingRow, SettingsLook, Switch } from "./SettingsPrimitives";

/** Take turns calls read only each turn's final answer, holding tool lines, progress and intermediate replies. */
export function VoiceFinalOnlySetting() {
  const on = useStoreSelector((s) => s.config?.tts?.speakOnlyFinal === true);
  const dispatch = useStoreDispatch();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const settings = useContext(SettingsLook);
  const toggle = () => {
    setSaving(true);
    setError(null);
    api("/api/config", { method: "PUT", body: JSON.stringify({ tts: { speakOnlyFinal: !on } }) })
      .then((status: ConfigStatus) => dispatch({ type: "configStatus", config: status }))
      .catch((failure: Error) => setError(failure.message))
      .finally(() => setSaving(false));
  };
  if (settings) {
    return (
      <div data-voice-final-only className="contents">
        <SettingRow title={t("voice.speakOnlyFinal")} subtitle={t("voice.speakOnlyFinal.help")} leading={<span aria-hidden="true" />}
          message={error ? <span role="alert" className="text-danger">{error}</span> : undefined}>
          <Switch checked={on} disabled={saving} aria-label={t("voice.speakOnlyFinal")} onClick={toggle} />
        </SettingRow>
      </div>
    );
  }
  return (
    <div data-voice-final-only className="flex items-center justify-between gap-4 px-3 py-2.5">
      <div className="min-w-0">
        <div className="text-[14px] font-medium leading-5 text-ink">{t("voice.speakOnlyFinal")}</div>
        <div className="mt-0.5 text-[12px] leading-4 text-ink-secondary">{t("voice.speakOnlyFinal.help")}</div>
        {error && <div role="alert" className="mt-1 text-[12px] text-danger">{error}</div>}
      </div>
      <Switch checked={on} disabled={saving} aria-label={t("voice.speakOnlyFinal")} onClick={toggle} />
    </div>
  );
}
