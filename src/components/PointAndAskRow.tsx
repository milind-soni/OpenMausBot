import { useEffect, useState } from "react";
import type { PointAndAskState } from "../../shared/point-and-ask";
import { t } from "@/lib/i18n";
import { SettingRow, Switch } from "./SettingsPrimitives";

/** Point and ask's switch: this Mac app's own page only, where the bridge is. */
export function PointAndAskRow() {
  const bridge = window.ogb?.pointAndAsk;
  const [state, setState] = useState<PointAndAskState | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    void bridge?.state().then((next) => { if (live) setState(next); }).catch(() => {});
    return () => { live = false; };
  }, [bridge]);
  if (!bridge || !state?.available) return null;
  const change = () => {
    setBusy(true); setFailed(false);
    void bridge.set(!state.enabled).then(setState, () => setFailed(true)).finally(() => setBusy(false));
  };
  return (
    <SettingRow title={t("settings.point.title")} subtitle={t("settings.point.subtitle")}
      message={failed ? <div role="alert" className="text-danger">{t("settings.point.failed")}</div> : null}>
      <Switch data-point-and-ask="" checked={state.enabled} disabled={busy} aria-label={t("settings.point.title")} onClick={change} />
    </SettingRow>
  );
}
