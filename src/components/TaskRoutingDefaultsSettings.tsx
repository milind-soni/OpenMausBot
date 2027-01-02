import { useRef, useState } from "react";
import { X } from "lucide-react";

import { t } from "@/lib/i18n";
import { api, type Bot, type ConfigStatus } from "@/state/store";
import { useStoreDispatch, useStoreSelector, useStoreSource } from "@/state/store-select";
import type { TaskRoutingDefaults, TaskTierName } from "../../shared/model-routing";
import { BackupChooser } from "./bot-panel/BackupAis";
import { ConfirmDialog } from "./ConfirmDialog";
import { SettingRow, SettingsGroup, SettingsRows, Switch } from "./SettingsPrimitives";
import { placeKeyOf } from "../../shared/place-ids";
import { applyTaskRoutingDefaultAfterSave, createTaskRoutingDefaultsSaver, type TaskRoutingDefaultChange } from "./task-routing-defaults";

const TIERS = [
  ["free", "botPanel.model.taskRouting.free"],
  ["daily", "botPanel.model.taskRouting.daily"],
  ["advanced", "botPanel.model.taskRouting.advanced"],
] as const;

const PICKER_BOT = { name: "", color: "green", modelSelection: { instanceId: "", model: "" } } as Bot;

export function TaskRoutingDefaultsSettings() {
  const config = useStoreSelector((s) => s.config), dispatch = useStoreDispatch(), source = useStoreSource();
  const [draft, setDraft] = useState<TaskRoutingDefaults | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<{ next: TaskRoutingDefaults; change: TaskRoutingDefaultChange } | null>(null);
  const write = useRef<(next: TaskRoutingDefaults) => Promise<void>>(async () => {});
  write.current = async (next) => {
    try {
      dispatch({ type: "configStatus", config: await api<ConfigStatus>("/api/config", { method: "PUT", body: JSON.stringify({ taskRoutingDefaults: next }) }) });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      throw cause;
    }
  };
  const saver = useRef<ReturnType<typeof createTaskRoutingDefaultsSaver> | null>(null);
  saver.current ??= createTaskRoutingDefaultsSaver((next) => write.current(next));
  const value = draft ?? config?.taskRoutingDefaults ?? {};
  const save = async (next: TaskRoutingDefaults) => {
    setDraft(next);
    setError("");
    try {
      const ok = await saver.current!(next);
      if (ok) {
        setError("");
        setDraft((current) => (current === next ? null : current));
      }
      return ok;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    }
  };
  const ownBots = () => source.getState().bots.filter((bot) => placeKeyOf(bot.id) === null);
  const ask = (next: TaskRoutingDefaults, change: TaskRoutingDefaultChange) => {
    if (!ownBots().length) { void save(next); return; }
    setPending({ next, change });
  };
  const finish = (apply: boolean) => {
    if (!pending) return;
    const { next, change } = pending;
    setPending(null);
    void applyTaskRoutingDefaultAfterSave(save(next), ownBots(), change, apply, (botId, body) => dispatch({ type: "updateBot", botId, patch: body }));
  };
  const setTier = (tier: TaskTierName, selection: TaskRoutingDefaults[TaskTierName] | undefined) => {
    const next = { ...value };
    if (selection) next[tier] = selection;
    else delete next[tier];
    ask(next, { tier });
  };
  return (
    <>
      <SettingsGroup label={t("settings.taskRouting.title")} description={t("settings.taskRouting.line")} block="task-routing-defaults">
        <SettingsRows>
          <SettingRow title={t("settings.taskRouting.auto")} message={error ? <span role="alert" className="text-danger">{error}</span> : undefined}>
            <Switch
              data-testid="task-routing-default-auto"
              aria-label={t("settings.taskRouting.auto")}
              checked={value.enabled === true}
              disabled={!config}
              onClick={() => ask({ ...value, enabled: value.enabled !== true }, { auto: true })}
            />
          </SettingRow>
          {TIERS.map(([tier, key]) => {
            const current = value[tier] ?? null;
            return (
              <SettingRow key={tier} title={t(key)}>
                <div className="flex min-w-0 items-center">
                  <BackupChooser main bot={PICKER_BOT} current={current} exclude={new Set()} label={t(key)} className="flex min-w-0 items-center gap-2"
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
      <ConfirmDialog
        open={pending !== null}
        tone="neutral"
        title={t("settings.taskRouting.applyTitle")}
        body={t("settings.taskRouting.applyBody")}
        confirmLabel={t("settings.taskRouting.applyAll")}
        cancelLabel={t("settings.taskRouting.keepBots")}
        onCancel={() => finish(false)}
        onConfirm={() => finish(true)}
      />
    </>
  );
}
