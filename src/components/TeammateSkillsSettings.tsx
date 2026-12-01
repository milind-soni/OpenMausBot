import { useRef, useState } from "react";

import { t } from "@/lib/i18n";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { api, type ConfigStatus } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { Select } from "./Select";
import { SettingRow } from "./SettingsPrimitives";

type Mode = NonNullable<NonNullable<ConfigStatus["features"]>["teammateSkills"]>;

const MODES = [
  { value: "apply", label: "settings.teammateSkills.yes" },
  { value: "ask", label: "settings.teammateSkills.ask" },
  { value: "off", label: "settings.teammateSkills.no" },
] as const satisfies ReadonlyArray<{ value: Mode; label: string }>;

/** Whether a lead bot may turn its teammates' skills on or off: the server's `teammateSkills`, for its owner or admins. */
export function TeammateSkillsSettings() {
  const state = useStoreSelector((s) => ({ config: s.config }), sameFields), dispatch = useStoreDispatch();
  const admin = useOwnerOrAdmin();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const current = state.config?.features?.teammateSkills;
  // An older server says nothing about it; a member never sees it.
  if (!current || admin === false) return null;
  const save = async (teammateSkills: Mode) => {
    if (inFlight.current || teammateSkills === current) return;
    inFlight.current = true;
    setSaving(true);
    setError("");
    try {
      const config = await api<ConfigStatus>("/api/config", { method: "PUT", body: JSON.stringify({ teammateSkills }) });
      dispatch({ type: "configStatus", config });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("settings.teammateSkills.error"));
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };
  return (
    <div data-settings-block="teammate-skills" className="contents">
      <SettingRow title={t("settings.teammateSkills.title")} subtitle={t("settings.teammateSkills.line")}
        message={error ? <span role="alert" className="text-danger">{error}</span> : undefined}>
        <Select id="teammate-skills" aria-label={t("settings.teammateSkills.title")} value={current} disabled={saving}
          onChange={(event) => void save(event.target.value as Mode)}>
          {MODES.map((mode) => <option key={mode.value} value={mode.value}>{t(mode.label)}</option>)}
        </Select>
      </SettingRow>
    </div>
  );
}
