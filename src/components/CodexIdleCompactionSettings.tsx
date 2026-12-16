import { useRef, useState } from "react";

import { t } from "@/lib/i18n";
import { api, type ConfigStatus } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { Select } from "./Select";
import { SettingRow } from "./SettingsPrimitives";

const IDLE_MINUTES = [1, 3, 5, 10, 15, 30, 60, 120, 240, 1440];

export function CodexIdleCompactionSettings() {
  const state = useStoreSelector((s) => ({ config: s.config }), sameFields);
  const dispatch = useStoreDispatch();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const current = state.config?.codexIdleCompaction;

  const save = async (idleMinutes: number) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setError("");
    try {
      const config = await api<ConfigStatus>("/api/config", {
        method: "PATCH",
        body: JSON.stringify({ context: { codexIdleCompaction: { idleMinutes } } }),
      });
      dispatch({ type: "configStatus", config });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("settings.codexIdleCompaction.error"));
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };

  if (!current?.enabled) return null;
  const options = [...new Set([...IDLE_MINUTES, current.idleMinutes])].sort((left, right) => left - right);
  return (
    <SettingRow title={t("settings.codexIdleCompaction.after")}
      message={error ? <span role="alert" className="text-danger">{error}</span> : saving ? <span role="status" className="sr-only">{t("settings.threads.saving")}</span> : undefined}>
      <Select id="codex-idle-compaction-minutes" aria-label={t("settings.codexIdleCompaction.after")}
        value={current.idleMinutes} disabled={saving}
        onChange={(event) => void save(Number(event.target.value))}>
        {options.map((minutes) => (
          <option key={minutes} value={minutes}>{t("settings.codexIdleCompaction.minutes", { minutes })}</option>
        ))}
      </Select>
    </SettingRow>
  );
}
