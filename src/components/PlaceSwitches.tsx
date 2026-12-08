import { useState } from "react";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { type OwnPlace, ownPlaceName, placeNames, placeSwitchLine, setOwnPlace } from "@/lib/place-switches";
import { type PlacesTogetherState, setPlacesTogether } from "@/lib/places-together";
import { SettingRow, SettingsGroup, SettingsRows, Switch } from "./SettingsPrimitives";

const failedLine = () => <span role="alert" className="block text-danger">{t("together.switch.failed")}</span>;

function PlaceSwitch({ place }: { place: OwnPlace }) {
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  const name = ownPlaceName(place), on = !place.off;
  const turn = () => {
    setBusy(true); setFailed(false);
    void setOwnPlace(place.key, !on).catch(() => setFailed(true)).finally(() => setBusy(false));
  };
  return <div data-place-switch={place.key} data-place-on={on ? "on" : "off"} className="contents">
    <SettingRow title={name} subtitle={placeSwitchLine(place)} message={failed ? failedLine() : undefined}>
      <Switch checked={on} disabled={busy} aria-label={name} onClick={turn} />
    </SettingRow>
  </div>;
}

/** Settings → Plan & billing on this computer's page: in Advanced, a switch for each place of the person's own besides
 * this one. Only while the person has their places apart (the notice's or the rail's choice) is there one switch, to
 * bring them together again. */
export function PlaceSwitches({ together }: { together: PlacesTogetherState }) {
  const advanced = useAdvancedMode();
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  const turn = () => {
    setBusy(true); setFailed(false);
    void setPlacesTogether(true).catch(() => setFailed(true)).finally(() => setBusy(false));
  };
  const others = advanced && together.on ? (together.places ?? []).filter((place) => !place.here) : [];
  if (together.on && others.length === 0) return null;
  return <SettingsGroup block="together">
    <SettingsRows>
      {!together.on && <div data-places-together="off" className="contents">
        <SettingRow title={t("places.switch.title")} subtitle={`${t("places.switch.line", { places: placeNames() })} ${t("together.switch.commandsAll")}`}
          message={failed ? failedLine() : undefined}>
          <Switch checked={false} disabled={busy} aria-label={t("places.switch.title")} onClick={turn} />
        </SettingRow>
      </div>}
      {others.map((place) => <PlaceSwitch key={place.key} place={place} />)}
    </SettingsRows>
  </SettingsGroup>;
}
