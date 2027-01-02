import { useState } from "react";
import hindsightLogo from "@/assets/hindsight/logo.png";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { api, type ConfigStatus } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { hindsightConnectShown } from "@/lib/hindsight-connect";
import { HindsightConnect } from "../keys/HindsightConnect";
import { KeyRow } from "../keys/KeyRow";
import { SettingRow, SettingsGroup, SettingsRows, Switch } from "../SettingsPrimitives";

const STATE_LINE: Record<"needsKey" | "on" | "rejected", LocaleKey> = {
  needsKey: "settings.externalMemory.hindsight.needsKey",
  on: "settings.externalMemory.hindsight.on",
  rejected: "settings.externalMemory.hindsight.rejected",
};

/** Hindsight, a partner, as every bot's long-term memory: off until it is switched on here and its key is saved under it. */
export function ExternalMemorySettings() {
  const hindsight = useStoreSelector((s) => s.config?.hindsight);
  const dispatch = useStoreDispatch();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  if (!hindsight) return null;
  const on = hindsight.enabled;
  const state = !on ? null : !hindsight.configured ? "needsKey" : hindsight.rejected ? "rejected" : "on";
  const save = async (change: { enabled?: boolean; replaceMemory?: boolean; bank?: "perBot" | "shared"; saveAllChats?: boolean }) => {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const config: ConfigStatus = await api("/api/config", { method: "PATCH", body: JSON.stringify({ hindsight: change }) });
      dispatch({ type: "configStatus", config });
    } catch {
      setError(t("settings.features.error"));
    } finally {
      setSaving(false);
    }
  };
  const replaces = hindsight.replacesMemory === true;
  const shared = hindsight.bank === "shared";
  const allChats = hindsight.saveAllChats === true;
  const message = error ? <p role="alert" className="text-danger">{error}</p>
    : state ? <p data-hindsight-state={state} className={state === "rejected" ? "text-danger" : state === "on" ? "text-success" : undefined}>{t(STATE_LINE[state])}</p> : null;
  return (
    <SettingsGroup label={t("settings.externalMemory.group")} block="external-memory">
      <SettingsRows icons>
        <SettingRow title="Hindsight" tag={t("hostedMcp.partner")} subtitle={t("settings.externalMemory.hindsight.line")} message={message}
          leading={<img src={hindsightLogo} alt="" width={32} height={32} className="size-8 rounded-lg object-contain" />}>
          <Switch data-hindsight-switch="" checked={on} aria-label={t("settings.externalMemory.hindsight.switch")} disabled={saving} onClick={() => void save({ enabled: !on })}
            className="disabled:cursor-wait disabled:opacity-50" />
        </SettingRow>
        {on && <KeyRow id="hindsight" rejected={hindsight.rejected === true}
          connect={hindsightConnectShown({ hindsight }) ? (save) => <HindsightConnect onKey={save} /> : undefined} />}
        {on && (
          <SettingRow title={t("settings.externalMemory.hindsight.replace")} subtitle={t("settings.externalMemory.hindsight.replaceHint")}>
            <Switch data-hindsight-replace="" checked={replaces} aria-label={t("settings.externalMemory.hindsight.replace")} disabled={saving} onClick={() => void save({ replaceMemory: !replaces })}
              className="disabled:cursor-wait disabled:opacity-50" />
          </SettingRow>
        )}
        {on && (
          <SettingRow title={t("settings.externalMemory.hindsight.shared")} subtitle={t(shared ? "settings.externalMemory.hindsight.sharedOn" : "settings.externalMemory.hindsight.sharedHint")}>
            <Switch data-hindsight-shared="" checked={shared} aria-label={t("settings.externalMemory.hindsight.shared")} disabled={saving} onClick={() => void save({ bank: shared ? "perBot" : "shared" })}
              className="disabled:cursor-wait disabled:opacity-50" />
          </SettingRow>
        )}
        {on && (
          <SettingRow title={t("settings.externalMemory.hindsight.allChats")} subtitle={t("settings.externalMemory.hindsight.allChatsHint")}>
            <Switch data-hindsight-all-chats="" checked={allChats} aria-label={t("settings.externalMemory.hindsight.allChats")} disabled={saving} onClick={() => void save({ saveAllChats: !allChats })}
              className="disabled:cursor-wait disabled:opacity-50" />
          </SettingRow>
        )}
      </SettingsRows>
    </SettingsGroup>
  );
}
