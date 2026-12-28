import { useEffect, useState } from "react";
import { t } from "@/lib/i18n";
import { type CommandsBetween, commandsLine, placeNameOf, readCommandsBetween, setCommandsBetween } from "@/lib/place-switches";
import type { PlacesTogetherState } from "@/lib/places-together";
import { SettingRow, SettingsGroup, SettingsRows, Switch } from "./SettingsPrimitives";

const failedLine = () => <span role="alert" className="block text-danger">{t("together.switch.failed")}</span>;

/** One place's work on another: off until the person turns it on here, after one sentence says what that allows. */
function Between({ row, places, changed }: { row: CommandsBetween; places: PlacesTogetherState["places"]; changed(rows: CommandsBetween[]): void }) {
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false), [asking, setAsking] = useState(false);
  const clouds = row.from === "cloud" && row.to === "computer";
  const from = placeNameOf(row.from, places), to = placeNameOf(row.to, places);
  const title = clouds ? t("places.commands.cloudsHere") : t("places.commands.title", { from, to });
  const line = clouds ? (row.on ? t("places.commands.cloudsHereOn") : t("places.commands.cloudsHereOff")) : commandsLine(row, from, to);
  const sentence = clouds ? t("places.commands.cloudsHereAsk") : t("places.commands.ask", { from, to });
  const turn = (on: boolean) => {
    setBusy(true); setFailed(false); setAsking(false);
    void setCommandsBetween(row.from, row.to, on).then(changed, () => setFailed(true)).finally(() => setBusy(false));
  };
  const ask = asking ? <span data-place-commands-ask="" className="block">
    <span className="block text-ink">{sentence}</span>
    <span className="mt-2 flex gap-2">
      <button type="button" data-place-commands-allow="" className="ui-button ui-button-sm ui-button-primary" onClick={() => turn(true)}>{t("places.commands.allow")}</button>
      <button type="button" className="ui-button ui-button-sm" onClick={() => setAsking(false)}>{t("common.cancel")}</button>
    </span>
  </span> : undefined;
  return <div data-place-commands={`${row.from}>${row.to}`} data-place-commands-on={row.on ? "on" : "off"} className="contents">
    <SettingRow title={title} subtitle={line} message={failed ? failedLine() : ask}>
      <Switch checked={row.on} disabled={busy || row.state !== "ready"} aria-label={title} onClick={() => (row.on ? turn(false) : asking ? setAsking(false) : setAsking(true))} />
    </SettingRow>
  </div>;
}

/** Settings → Plan & billing, in Advanced, while the person's places work together: which of them may run commands on
 * which. This computer's own switch for its Clouds (lending's, as `together.commands` says it), then one for each way
 * between My Cloud and each server that links it. */
export function PlaceCommands({ together }: { together: PlacesTogetherState }) {
  const [rows, setRows] = useState<CommandsBetween[]>([]);
  // Asked again whenever main says something changed (a server linked, a place turned off).
  useEffect(() => {
    let live = true;
    void readCommandsBetween().then((next) => { if (live) setRows(next); }, () => {});
    return () => { live = false; };
  }, [together]);
  const cloud = together.places?.some((place) => place.key === "cloud" && !place.off) === true && typeof together.commands === "boolean";
  const shown: CommandsBetween[] = [...(cloud ? [{ from: "cloud", to: "computer", on: together.commands === true, state: "ready" } as const] : []), ...rows];
  if (!shown.length) return null;
  return <SettingsGroup block="place-commands" label={t("places.commands.label")}>
    <SettingsRows>
      {shown.map((row) => <Between key={`${row.from}>${row.to}`} row={row} places={together.places} changed={setRows} />)}
    </SettingsRows>
  </SettingsGroup>;
}
