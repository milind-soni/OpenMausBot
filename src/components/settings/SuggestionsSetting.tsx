import { useState } from "react";

import { t } from "@/lib/i18n";
import { api, type ConfigStatus } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { SUGGESTION_LEVELS, type SuggestionLevel } from "../../../shared/suggestion-level";
import { Segmented, SettingRow } from "../SettingsPrimitives";

const LABELS = {
  off: "settings.features.suggestionsOff",
  fewer: "settings.features.suggestionsFewer",
  normal: "settings.features.suggestionsNormal",
  more: "settings.features.suggestionsMore",
} as const;

/** How often bots bring things up themselves; shown where the server lists the level. */
export function SuggestionsSetting() {
  const level = useStoreSelector((s) => s.config?.features?.suggestions);
  const dispatch = useStoreDispatch();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  if (!level) return null;
  const choose = async (next: SuggestionLevel) => {
    // The level already shown is saved too: any save starts stopped looks again.
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const config: ConfigStatus = await api("/api/config", { method: "PUT", body: JSON.stringify({ features: { suggestions: next } }) });
      dispatch({ type: "configStatus", config });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("settings.features.error"));
    } finally {
      setSaving(false);
    }
  };
  return (
    <SettingRow title={t("settings.features.suggestions")} subtitle={t("settings.features.suggestionsLine")}
      message={error ? <p role="alert" className="text-danger">{error}</p> : null}>
      <Segmented value={level} label={t("settings.features.suggestions")} disabled={saving} onChange={(next) => void choose(next)}
        options={SUGGESTION_LEVELS.map((value) => ({ value, label: t(LABELS[value]) }))} />
    </SettingRow>
  );
}
