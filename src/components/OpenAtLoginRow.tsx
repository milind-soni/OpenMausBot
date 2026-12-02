import { useEffect, useState } from "react";
import { t } from "@/lib/i18n";
import { SettingRow, Switch } from "./SettingsPrimitives";

type StartInTray = { available: boolean; on: boolean; own: boolean };
type OpenAtLogin = { available: boolean; on: boolean; startInTray?: StartInTray };

export function OpenAtLoginRow({ simple = false }: { simple?: boolean }) {
  const bridge = window.ogb?.openAtLogin;
  const [state, setState] = useState<OpenAtLogin | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<"login" | "tray" | null>(null);
  useEffect(() => {
    let alive = true;
    void bridge?.state().then((next) => { if (alive) setState(next); }).catch(() => {});
    return () => { alive = false; };
  }, [bridge]);
  if (!bridge || !state?.available) return null;
  const set = (on: boolean) => {
    setBusy(true); setFailed(null);
    void bridge.set(on).then(setState, () => setFailed("login")).finally(() => setBusy(false));
  };
  const setStartInTray = (on: boolean) => {
    const setOnServer = bridge.setStartInTray;
    if (!setOnServer) return;
    setBusy(true); setFailed(null);
    void setOnServer(on).then(setState, () => setFailed("tray")).finally(() => setBusy(false));
  };
  const tray = state.startInTray;
  return <>
    <SettingRow title={t("settings.openAtLogin.title")} subtitle={t(simple ? "settings.simple.openAtLogin" : "settings.openAtLogin.subtitle")}
      message={failed === "login" ? <span role="alert" className="text-danger">{t("settings.openAtLogin.failed")}</span> : undefined}>
      <Switch checked={state.on} disabled={busy} aria-label={t("settings.openAtLogin.title")} onClick={() => set(!state.on)} />
    </SettingRow>
    {state.on && tray?.available && tray.own && bridge.setStartInTray && (
      <SettingRow title={t("settings.openAtLogin.startInTray")} subtitle={t("settings.openAtLogin.startInTraySubtitle")}
        message={failed === "tray" ? <span role="alert" className="text-danger">{t("settings.openAtLogin.failed")}</span> : undefined}>
        <Switch checked={tray.on} disabled={busy} aria-label={t("settings.openAtLogin.startInTray")} onClick={() => setStartInTray(!tray.on)} />
      </SettingRow>
    )}
  </>;
}
