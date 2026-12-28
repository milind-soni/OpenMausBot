import { useState } from "react";
import { codexUserSkillsEnabled } from "@/lib/feature-flags";
import { t } from "@/lib/i18n";
import { api, type ConfigStatus } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { Switch } from "./SettingsPrimitives";

/** Whether Codex bots keep loading skills from the Codex folders where OpenMausBot runs. */
export function CodexUserSkillsSwitch() {
  const config = useStoreSelector((s) => s.config);
  const dispatch = useStoreDispatch();
  const enabled = codexUserSkillsEnabled(config);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  if (!config) return null;

  const toggle = async () => {
    if (saving) return;
    setSaving(true);
    setFailed(false);
    try {
      const next: ConfigStatus = await api("/api/config", {
        method: "PATCH",
        body: JSON.stringify({ features: { codexUserSkills: !enabled } }),
      });
      dispatch({ type: "configStatus", config: next });
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mt-4 flex items-start justify-between gap-4 rounded-2xl border border-hairline/50 bg-card px-4 py-4 sm:px-5">
      <div className="min-w-0">
        <div className="text-[14px] font-medium text-ink">{t("mcp.codexSkills.title")}</div>
        <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">{t("mcp.codexSkills.desc")}</p>
        {failed && <p role="alert" className="mt-1 text-[12px] text-danger">{t("mcp.claude.error")}</p>}
      </div>
      <Switch
        checked={enabled}
        aria-label={t("mcp.codexSkills.aria")}
        disabled={saving}
        onClick={() => void toggle()}
        className="mt-0.5 shrink-0 disabled:cursor-wait disabled:opacity-50"
      />
    </div>
  );
}
