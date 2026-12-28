import { useContext, useState } from "react";
import { api, type ConfigStatus } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { intlLocale, t } from "@/lib/i18n";
import { callPauseMs, CALL_PAUSE_MS_CHOICES } from "../../shared/live-call";
import { Select } from "./Select";
import { SettingRow, SettingsLook } from "./SettingsPrimitives";

/** How long a quiet spell ends the person's turn in a Take turns call. */
export function VoiceCallPauseSetting() {
  const dispatch = useStoreDispatch();
  const saved = useStoreSelector((state) => state.config?.tts?.callPauseMs);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const settings = useContext(SettingsLook);
  const value = callPauseMs(saved);
  const save = (pauseMs: number) => {
    setSaving(true);
    setError(null);
    api("/api/config", { method: "PUT", body: JSON.stringify({ tts: { callPauseMs: pauseMs } }) })
      .then((status: ConfigStatus) => dispatch({ type: "configStatus", config: status }))
      .catch((failure: Error) => setError(failure.message))
      .finally(() => setSaving(false));
  };
  const picker = (
    <Select size="sm" aria-label={t("voice.callPause")} value={String(value)} disabled={saving}
      onChange={(event) => save(Number(event.target.value))}>
      {[...new Set([...CALL_PAUSE_MS_CHOICES, value])].sort((a, b) => a - b).map((ms) => (
        <option key={ms} value={ms}>{t("voice.callPause.seconds", { seconds: (ms / 1000).toLocaleString(intlLocale(), { maximumFractionDigits: 1 }) })}</option>
      ))}
    </Select>
  );
  const alert = error ? <span role="alert" className="text-danger">{error}</span> : undefined;
  if (settings) {
    return (
      <div data-voice-call-pause className="contents">
        <SettingRow title={t("voice.callPause")} subtitle={t("voice.callPause.help")} leading={<span aria-hidden="true" />} message={alert}>
          {picker}
        </SettingRow>
      </div>
    );
  }
  return (
    <div data-voice-call-pause className="flex items-center justify-between gap-4 px-3 py-2.5">
      <div className="min-w-0">
        <div className="text-[14px] font-medium leading-5 text-ink">{t("voice.callPause")}</div>
        <div className="mt-0.5 text-[12px] leading-4 text-ink-secondary">{t("voice.callPause.help")}</div>
        {error && <div role="alert" className="mt-1 text-[12px] text-danger">{error}</div>}
      </div>
      {picker}
    </div>
  );
}
