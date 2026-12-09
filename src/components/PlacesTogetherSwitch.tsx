import { useState } from "react";
import { t } from "@/lib/i18n";
import { setPlacesTogether, usePlacesTogether } from "@/lib/places-together";
import { PlaceSwitches } from "./PlaceSwitches";
import { SettingRow, SettingsGroup, SettingsRows, Switch } from "./SettingsPrimitives";

/** Settings → Plan & billing: this computer's bots and My Cloud's in one sidebar, on by default once its notice was shown.
 * Shown only where main offers it; My Cloud's page can turn it off, and only this computer's page turns it on.
 * `allPlaces` (`features.allPlaces` on this computer's page): the switch is for every place of the person's own; `linking`
 * (`features.placesWorkTogether` as well): their bots hand each other work. */
export function PlacesTogetherSwitch({ allPlaces = false, linking = false }: { allPlaces?: boolean; linking?: boolean }) {
  const together = usePlacesTogether();
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  if (!together?.available || (!together.on && together.here !== "computer")) return null;
  if (allPlaces && together.here === "computer") return <PlaceSwitches together={together} linking={linking} />;
  const turn = () => {
    setBusy(true); setFailed(false);
    void setPlacesTogether(!together.on).catch(() => setFailed(true)).finally(() => setBusy(false));
  };
  return <SettingsGroup block="together">
    <SettingsRows>
      <div data-places-together={together.on ? "on" : "off"} className="contents">
        <SettingRow title={t("together.switch.title")} subtitle={`${t("together.switch.lineDefault")} ${t("together.switch.commandsAll")}`}
          message={failed ? <span role="alert" className="block text-danger">{t("together.switch.failed")}</span> : undefined}>
          <Switch checked={together.on} disabled={busy} aria-label={t("together.switch.title")} onClick={turn} />
        </SettingRow>
      </div>
    </SettingsRows>
  </SettingsGroup>;
}
