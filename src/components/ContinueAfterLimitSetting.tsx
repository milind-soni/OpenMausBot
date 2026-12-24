import { useState } from "react";
import { api, type ConfigStatus } from "@/state/store";
import { t } from "@/lib/i18n";
import { continueAfterLimitEnabled } from "@/lib/feature-flags";
import { SettingRow, SettingsRows, Switch } from "./SettingsPrimitives";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";

/** One switch: a turn that stops on a usage limit with a known reset sets up its own "continue when the limit resets". */
export function ContinueAfterLimitSetting() {
  const config = useStoreSelector((s) => s.config), dispatch = useStoreDispatch();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const enabled = continueAfterLimitEnabled(config);

  const toggle = async () => {
    if (saving) return;
    setSaving(true);
    setFailed(false);
    try {
      const next: ConfigStatus = await api("/api/config", { method: "PATCH", body: JSON.stringify({ features: { continueAfterLimit: !enabled } }) });
      dispatch({ type: "configStatus", config: next });
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsRows>
      <SettingRow title={t("settings.continueAfterLimit.title")} subtitle={t("settings.continueAfterLimit.desc")}
        message={failed ? <span role="alert" className="text-danger">{t("settings.continueAfterLimit.error")}</span> : undefined}>
        <Switch checked={enabled} disabled={saving || !config} aria-label={t("settings.continueAfterLimit.title")} onClick={() => void toggle()} />
      </SettingRow>
    </SettingsRows>
  );
}
