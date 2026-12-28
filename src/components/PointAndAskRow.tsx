import { useEffect, useState } from "react";
import type { PointAndAskState } from "../../shared/point-and-ask";
import { t } from "@/lib/i18n";
import { SettingRow, Switch } from "./SettingsPrimitives";

/** Local capture stays hidden until enabled. A paired destination can opt in from Settings. */
export function PointAndAskRow({ remoteMac = false }: { remoteMac?: boolean }) {
  const bridge = window.ogb?.pointAndAsk;
  const [state, setState] = useState<PointAndAskState | null | undefined>(undefined);
  const [listed, setListed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    void bridge?.state().then((next) => { if (live) { setState(next); setListed(next.enabled || next.paired === true); } }).catch(() => { if (live) setState(null); });
    return () => { live = false; };
  }, [bridge]);
  if (bridge && state === undefined) return null;
  if (!bridge || !state?.available) {
    return remoteMac ? <SettingRow title={t("settings.point.title")} subtitle={t("settings.remoteShortcut.unavailable")}>{null}</SettingRow> : null;
  }
  if (!listed) return null;
  const change = () => {
    setBusy(true); setFailed(false);
    const saving = state.pointScope ? bridge.set(!state.enabled, state.pointScope) : bridge.set(!state.enabled);
    void saving.then(setState, () => setFailed(true)).finally(() => setBusy(false));
  };
  return (
    <SettingRow title={t("settings.point.title")} subtitle={t("settings.point.subtitle")}
      message={failed ? <div role="alert" className="text-danger">{t("settings.point.failed")}</div> : null}>
      <Switch data-point-and-ask="" checked={state.enabled} disabled={busy} aria-label={t("settings.point.title")} onClick={change} />
    </SettingRow>
  );
}
