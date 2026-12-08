import { useContext, useState } from "react";
import { api, type ConfigStatus } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { t } from "@/lib/i18n";
import { SettingRow, SettingsLook, Switch } from "./SettingsPrimitives";

/** The installation's "Voice note with every reply": each bot follows it unless its own Voice & alerts says otherwise. */
export function VoiceEveryReplySetting() {
  const on = useStoreSelector((s) => s.config?.tts?.everyReply === true);
  const dispatch = useStoreDispatch();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const settings = useContext(SettingsLook);
  const toggle = () => {
    setSaving(true);
    setError(null);
    api("/api/config", { method: "PUT", body: JSON.stringify({ tts: { everyReply: !on } }) })
      .then((status: ConfigStatus) => dispatch({ type: "configStatus", config: status }))
      .catch((failure: Error) => setError(failure.message))
      .finally(() => setSaving(false));
  };
  // In Settings it is a row of the Voice and calls card, which leads with icons: an empty slot keeps its title on the
  // card's one text edge (x + 60).
  if (settings) {
    return (
      <div data-voice-every-reply className="contents">
        <SettingRow title={t("voice.everyReply")} subtitle={t("voice.everyReply.allHelp")} leading={<span aria-hidden="true" />}
          message={error ? <span role="alert" className="text-danger">{error}</span> : undefined}>
          <Switch checked={on} disabled={saving} aria-label={t("voice.everyReply")} onClick={toggle} />
        </SettingRow>
      </div>
    );
  }
  return (
    <div data-voice-every-reply className="flex items-center justify-between gap-4 px-3 py-2.5">
      <div className="min-w-0">
        <div className="text-[14px] font-medium leading-5 text-ink">{t("voice.everyReply")}</div>
        <div className="mt-0.5 text-[12px] leading-4 text-ink-secondary">{t("voice.everyReply.allHelp")}</div>
        {error && <div role="alert" className="mt-1 text-[12px] text-danger">{error}</div>}
      </div>
      <Switch checked={on} disabled={saving} aria-label={t("voice.everyReply")} onClick={toggle} />
    </div>
  );
}
