import { useEffect, useState } from "react";
import type { PointAndAskState } from "../../shared/point-and-ask";
import { t } from "@/lib/i18n";
import { SettingRow, Switch } from "./SettingsPrimitives";

/** Point and ask's switch: on this Mac or the owner's My Cloud, and only once `features.pointAndAsk` is on
 * in config.json: until the input can send, nobody is offered it. Turned off here, it stays listed so it can be turned
 * back on. */
export function PointAndAskRow() {
  const bridge = window.ogb?.pointAndAsk;
  const [state, setState] = useState<PointAndAskState | null>(null);
  const [listed, setListed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    void bridge?.state().then((next) => { if (live) { setState(next); setListed(next.enabled || next.paired === true); } }).catch(() => {});
    return () => { live = false; };
  }, [bridge]);
  if (!bridge || !state?.available || !listed) return null;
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
