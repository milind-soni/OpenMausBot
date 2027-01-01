import { X } from "lucide-react";

import { t } from "@/lib/i18n";
import { api, type Bot, type ConfigStatus } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import type { TaskRoutingDefaults, TaskTierName } from "../../shared/model-routing";
import { BackupChooser } from "./bot-panel/BackupAis";
import { SettingRow, SettingsGroup, SettingsRows, Switch } from "./SettingsPrimitives";

const TIERS = [
  ["free", "botPanel.model.taskRouting.free"],
  ["daily", "botPanel.model.taskRouting.daily"],
  ["advanced", "botPanel.model.taskRouting.advanced"],
] as const;

export function TaskRoutingDefaultsSettings() {
  const state = useStoreSelector((s) => ({ config: s.config, bots: s.bots }), sameFields), dispatch = useStoreDispatch();
  const value = state.config?.taskRoutingDefaults ?? {};
  const pickerBot = state.bots[0] ?? ({ name: "", color: "green", modelSelection: { instanceId: "", model: "" } } as Bot);
  const save = async (next: TaskRoutingDefaults) => {
    dispatch({ type: "configStatus", config: await api<ConfigStatus>("/api/config", { method: "PUT", body: JSON.stringify({ taskRoutingDefaults: next }) }) });
  };
  const setTier = (tier: TaskTierName, selection: TaskRoutingDefaults[TaskTierName] | undefined) => {
    const next = { ...value };
    if (selection) next[tier] = selection;
    else delete next[tier];
    void save(next);
  };
  return (
    <SettingsGroup label={t("settings.taskRouting.title")} description={t("settings.taskRouting.line")} block="task-routing-defaults">
      <SettingsRows>
        <SettingRow title={t("settings.taskRouting.auto")}>
          <Switch
            data-testid="task-routing-default-auto"
            aria-label={t("settings.taskRouting.auto")}
            checked={value.enabled === true}
            disabled={!state.config}
            onClick={() => void save({ ...value, enabled: value.enabled !== true })}
          />
        </SettingRow>
        {TIERS.map(([tier, key]) => {
          const current = value[tier] ?? null;
          return (
            <SettingRow key={tier} title={t(key)}>
              <div className="flex min-w-0 items-center">
                <BackupChooser main bot={pickerBot} current={current} exclude={new Set()} label={t(key)} className="flex min-w-0 items-center gap-2"
                  onPick={(selection) => setTier(tier, selection)}>
                  <span className="max-w-[12rem] truncate">{current ? current.model : t("botPanel.model.taskRoutingEmpty")}</span>
                </BackupChooser>
                {current && (
                  <button type="button" aria-label={t("botPanel.model.taskRoutingClear", { tier: t(key) })} className="rounded-md p-1 text-ink-secondary hover:bg-ink/[0.045]"
                    onClick={() => setTier(tier, undefined)}>
                    <X size={16} aria-hidden="true" />
                  </button>
                )}
              </div>
            </SettingRow>
          );
        })}
      </SettingsRows>
    </SettingsGroup>
  );
}
