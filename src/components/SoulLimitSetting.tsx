import { useState } from "react";
import { api } from "@/state/api";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { intlLocale, t } from "@/lib/i18n";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { SettingRow } from "./SettingsPrimitives";
import { Select } from "./Select";

const OPTIONS = [24_000, 48_000, 64_000];

export function SoulLimitSetting() {
  const current = useStoreSelector((state) => state.config?.soulLimit ?? 24_000);
  const dispatch = useStoreDispatch();
  const maySave = useOwnerOrAdmin() === true;
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  return <SettingRow title={t("settings.soulLimit.title")} subtitle={t("settings.soulLimit.subtitle")} message={failed ? <span role="alert" className="text-danger">{t("settings.soulLimit.failed")}</span> : undefined}>
    <Select size="sm" className="w-full max-w-[240px]" value={String(current)} disabled={!maySave || busy} aria-label={t("settings.soulLimit.title")}
      onChange={(event) => {
        const value = Number(event.target.value);
        if (!OPTIONS.includes(value)) return;
        setBusy(true); setFailed(false);
        void api("/api/config", { method: "PUT", body: JSON.stringify({ soulLimit: value }) })
          .then((config) => dispatch({ type: "configStatus", config }))
          .catch(() => setFailed(true))
          .finally(() => setBusy(false));
      }}>
      {OPTIONS.map((value) => <option key={value} value={value}>{t("settings.soulLimit.bytes", { bytes: value.toLocaleString(intlLocale()) })}</option>)}
    </Select>
  </SettingRow>;
}
