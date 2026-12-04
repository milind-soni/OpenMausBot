import { useState } from "react";
import { t } from "@/lib/i18n";
import { PRIVACY_DOCS_URL } from "@/lib/app-links";
import { saveDailyCheckin, saveUsageData, useUsageDataOn } from "@/lib/privacy-switches";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { useStoreDispatch, useStoreSelector, sameFields } from "@/state/store-select";
import { SettingRow, Switch } from "./SettingsPrimitives";

const Failed = () => <span role="alert" className="text-danger">{t("settings.privacy.failed")}</span>;

/** "Share usage data and fetch website icons": this page's own choice, and the server's for whoever may change its settings. */
export function UsageDataRow() {
  const on = useUsageDataOn();
  const canSave = useOwnerOrAdmin() === true;
  const { forcedBy, serverOff } = useStoreSelector((s) => ({ forcedBy: s.config?.privacy?.usageDataForcedBy, serverOff: s.config?.privacy?.usageData === false }), sameFields);
  const dispatch = useStoreDispatch();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const held = forcedBy ? t("settings.privacy.forced", { variable: forcedBy === "OMB_TELEMETRY" ? "OMB_TELEMETRY=0" : "DO_NOT_TRACK=1" })
    : serverOff && !canSave ? t("settings.privacy.serverOff") : null;
  const subtitle = <>
    {t("settings.privacy.usageData.subtitle")}{" "}
    <a href={PRIVACY_DOCS_URL} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline">{t("settings.privacy.link")}</a>
  </>;
  return (
    <SettingRow title={t("settings.privacy.usageData.title")} subtitle={subtitle} inert={held ?? undefined} inertText={held ?? undefined}
      message={failed ? <Failed /> : undefined}>
      <Switch checked={on && !held} disabled={busy || Boolean(held)} aria-label={t("settings.privacy.usageData.title")}
        onClick={() => {
          setBusy(true); setFailed(false);
          void saveUsageData(!on, canSave)
            .then((config) => { if (config) dispatch({ type: "configStatus", config }); }, () => setFailed(true))
            .finally(() => setBusy(false));
        }} />
    </SettingRow>
  );
}

/** "Daily check-in": the server's own, changed by whoever may change its settings. */
export function DailyCheckinRow() {
  const canSave = useOwnerOrAdmin() === true;
  const { on, forced } = useStoreSelector((s) => ({ on: s.config?.privacy?.dailyCheckin !== false, forced: Boolean(s.config?.privacy?.dailyCheckinForcedBy) }), sameFields);
  const dispatch = useStoreDispatch();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!canSave) return null;
  const held = forced ? t("settings.privacy.forced", { variable: "OMB_DAILY_CHECKIN=0" }) : null;
  return (
    <SettingRow title={t("settings.privacy.checkin.title")} subtitle={t("settings.privacy.checkin.subtitle")} inert={held ?? undefined} inertText={held ?? undefined}
      message={failed ? <Failed /> : undefined}>
      <Switch checked={on && !forced} disabled={busy || forced} aria-label={t("settings.privacy.checkin.title")}
        onClick={() => {
          setBusy(true); setFailed(false);
          void saveDailyCheckin(!on).then((config) => dispatch({ type: "configStatus", config }), () => setFailed(true)).finally(() => setBusy(false));
        }} />
    </SettingRow>
  );
}
