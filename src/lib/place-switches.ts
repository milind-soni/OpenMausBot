// Settings' switches for the person's own places, while every place is listed (`features.allPlaces`): each place's name
// and the one line under it, and the call that turns one place off or back on by itself.
import { intlLocale, t } from "./i18n";
import { relativeTime } from "./memory";
import type { PlacesTogetherState } from "./places-together";

export type OwnPlace = NonNullable<PlacesTogetherState["places"]>[number];

export function ownPlaceName(place: Pick<OwnPlace, "kind" | "name">): string {
  return place.kind === "my-cloud" ? t("cloudSetup.myCloud") : place.kind === "this-computer" ? t("rail.thisComputer") : place.name ?? "";
}

/** The places the one switch's line names: every listed place that is on, or this computer and My Cloud while main
 * lists none (the switch is off). */
export function placeNames(places: readonly OwnPlace[] | undefined): string {
  const named = places?.length ? places.filter((place) => !place.off).map(ownPlaceName).filter(Boolean) : [t("rail.thisComputer"), t("cloudSetup.myCloud")];
  return new Intl.ListFormat(intlLocale(), { type: "conjunction" }).format(named);
}

/** The line under a place's own switch: off, how it is doing when its bots can't be read now, else that they are listed. */
export function placeSwitchLine(place: OwnPlace, now = Date.now()): string {
  if (place.off) return t("places.switch.place.off");
  switch (place.state) {
    case "asleep": return t("places.switch.place.asleep");
    case "waking": return t("places.switch.place.waking");
    case "reconnecting": return t("places.switch.place.reconnecting");
    case "offline": return place.lastSeenAt === null ? t("places.switch.place.offline") : t("places.switch.place.offlineSeen", { when: relativeTime(place.lastSeenAt, now) });
    case "signed-out": return t("places.switch.place.signedOut", { name: ownPlaceName(place) });
    case "outdated": return t("places.switch.place.outdated");
    default: return t("places.switch.place.on");
  }
}

/** Turns one listed place off or back on; main tells the page what it kept. Rejects where main can't (an older app). */
export async function setOwnPlace(key: string, on: boolean): Promise<void> {
  const page = window.ogb?.remoteClient?.active ? undefined : window.ogb?.placesTogether;
  if (!page?.setPlace) throw new Error("unavailable");
  await page.setPlace(key, on);
}
