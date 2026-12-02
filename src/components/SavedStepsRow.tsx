import { useState } from "react";

import { savedStepsEnabled, savedStepsHere } from "@/lib/feature-flags";
import { t } from "@/lib/i18n";
import { api, type ConfigStatus } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { SettingRow, Switch } from "./SettingsPrimitives";

export function SavedStepsRow() {
  const config = useStoreSelector((state) => state.config);
  const dispatch = useStoreDispatch();
  const on = savedStepsEnabled(config);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  if (!savedStepsHere(config)) return null;
  const toggle = async () => {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const config: ConfigStatus = await api("/api/config", { method: "PATCH", body: JSON.stringify({ features: { savedSteps: !on } }) });
      dispatch({ type: "configStatus", config });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("settings.savedSteps.error"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingRow title={t("settings.savedSteps.title")} subtitle={t("settings.savedSteps.subtitle")}>
      <div className="flex flex-col items-end gap-1">
        <Switch checked={on} disabled={saving} aria-label={t("settings.savedSteps.aria")} onClick={toggle} />
        {error && <span role="alert" className="text-[12px] text-danger">{error}</span>}
      </div>
    </SettingRow>
  );
}
