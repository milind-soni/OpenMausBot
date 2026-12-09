import { useState } from "react";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { type OwnPlace, ownPlaceName, placeLinkLine, placeNames, placeSwitchLine, setOwnPlace } from "@/lib/place-switches";
import { type PlacesTogetherState, setPlacesTogether } from "@/lib/places-together";
import { PlaceCommands } from "./PlaceCommands";
import { SettingRow, SettingsGroup, SettingsRows, Switch } from "./SettingsPrimitives";

const failedLine = () => <span role="alert" className="block text-danger">{t("together.switch.failed")}</span>;

function PlaceSwitch({ place, linking }: { place: OwnPlace; linking: boolean }) {
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  const name = ownPlaceName(place), on = !place.off;
  const turn = () => {
    setBusy(true); setFailed(false);
    void setOwnPlace(place.key, !on).catch(() => setFailed(true)).finally(() => setBusy(false));
  };
  return <div data-place-switch={place.key} data-place-on={on ? "on" : "off"} className="contents">
    <SettingRow title={name} subtitle={linking ? placeLinkLine(place) : placeSwitchLine(place)} message={failed ? failedLine() : undefined}>
      <Switch checked={on} disabled={busy} aria-label={name} onClick={turn} />
    </SettingRow>
  </div>;
}

/** Settings → Plan & billing on this computer's page while every place of the person's own is listed: the one switch,
 * named for all of them, and in Advanced a switch for each place besides this one. `linking` (`features.placesWorkTogether`
 * too): the one switch says their bots hand each other work, each server's line says how its links stand, and Advanced
 * adds which places may run commands on which. */
export function PlaceSwitches({ together, linking = false }: { together: PlacesTogetherState; linking?: boolean }) {
  const advanced = useAdvancedMode();
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  const turn = () => {
    setBusy(true); setFailed(false);
    void setPlacesTogether(!together.on).catch(() => setFailed(true)).finally(() => setBusy(false));
  };
  const others = advanced && together.on ? (together.places ?? []).filter((place) => !place.here) : [];
  return <><SettingsGroup block="together">
    <SettingsRows>
      <div data-places-together={together.on ? "on" : "off"} className="contents">
        <SettingRow title={t("places.switch.title")} subtitle={`${t(linking ? "places.switch.lineTogether" : "places.switch.line", { places: placeNames(together.on ? together.places : undefined) })}${linking && advanced && together.on ? "" : ` ${t("together.switch.commandsAll")}`}`}
          message={failed ? failedLine() : undefined}>
          <Switch checked={together.on} disabled={busy} aria-label={t("places.switch.title")} onClick={turn} />
        </SettingRow>
      </div>
      {others.map((place) => <PlaceSwitch key={place.key} place={place} linking={linking} />)}
    </SettingsRows>
  </SettingsGroup>
  {linking && advanced && together.on && <PlaceCommands together={together} />}</>;
}
