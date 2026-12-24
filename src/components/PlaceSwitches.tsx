import { useState } from "react";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { type OwnPlace, ownPlaceName, placeLinkLine, setOwnPlace } from "@/lib/place-switches";
import type { PlacesTogetherState } from "@/lib/places-together";
import { PlaceCommands } from "./PlaceCommands";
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
    <SettingRow title={name} subtitle={placeLinkLine(place)} message={failed ? failedLine() : undefined}>
      <Switch checked={on} disabled={busy} aria-label={name} onClick={turn} />
    </SettingRow>
  </div>;
}

/** Settings → Plan & billing on this computer's page, in Advanced, while the person's places are together: a switch for
 * each place besides this one, its line saying how that place's links stand, then which places may run commands on
 * which. The places as a whole are turned from the rail's Show bots together. */
export function PlaceSwitches({ together }: { together: PlacesTogetherState }) {
  const advanced = useAdvancedMode();
  if (!advanced || !together.on) return null;
  const others = (together.places ?? []).filter((place) => !place.here);
  return <>{others.length > 0 && <SettingsGroup block="together">
    <SettingsRows>
      {others.map((place) => <PlaceSwitch key={place.key} place={place} />)}
    </SettingsRows>
  </SettingsGroup>}
  <PlaceCommands together={together} /></>;
}
