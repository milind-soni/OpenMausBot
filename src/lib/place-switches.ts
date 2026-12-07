// Settings' switches for the person's own places, while every place is listed (`features.allPlaces`): each place's name
// and the one line under it, and the call that turns one place off or back on by itself.
import { intlLocale, t } from "./i18n";
import { relativeTime } from "./memory";
import type { PlacesTogetherState } from "./places-together";
import type { CommandsBetween } from "../../electron/place-commands.mjs";

export type OwnPlace = NonNullable<PlacesTogetherState["places"]>[number];
export type { CommandsBetween };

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

/** The line under a server's own switch while the person's places work together (`features.placesWorkTogether`): how
 * its bots work with the other places, once it is on and answering. Anything else says what `placeSwitchLine` says. */
export function placeLinkLine(place: OwnPlace, now = Date.now()): string {
  const link = place.link;
  if (place.off || place.state !== "ready" || !link || place.kind !== "own-server") return placeSwitchLine(place, now);
  const name = ownPlaceName(place);
  switch (link.link) {
    case "linked": break;
    case "held": return t("places.switch.place.reconnecting");
    case "pairing": return t("places.link.connecting");
    case "outdated": return t("places.link.outdated", { name });
    case "refused": return t("places.link.refused", { name });
    case "other-server": return t("places.link.otherServer", { name });
    case null: return placeSwitchLine(place, now);
    default: return t("places.link.unreached", { name });
  }
  switch (link.cloud) {
    case "server-outdated": return t("places.link.notCloud", { name });
    case "cloud-outdated": return t("places.link.cloudOutdated");
    case "server-refused": case "cloud-refused": case "unreached": case "cloud-unreached": return t("places.link.cloudNotYet");
    default: return t("places.link.linked");
  }
}

const between = () => (window.ogb?.remoteClient?.active ? undefined : window.ogb?.placesTogether);

/** Whether My Cloud and each server that links it may run commands on each other, as the place keeping each says now.
 * None on an older app, or while main has none to show. */
export async function readCommandsBetween(): Promise<CommandsBetween[]> {
  const page = between();
  if (!page?.commandsBetween) return [];
  return page.commandsBetween();
}

/** Turns one of them on or off where it is kept; every one as it is after. Rejects with why when it could not. */
export async function setCommandsBetween(from: string, to: string, on: boolean): Promise<CommandsBetween[]> {
  const page = between();
  if (!page?.setCommandsBetween) throw new Error("unavailable");
  return page.setCommandsBetween(from, to, on);
}

/** A place as a switch between two of them names it. */
export function placeNameOf(key: string, places: readonly OwnPlace[] | undefined): string {
  if (key === "cloud") return t("cloudSetup.myCloud");
  if (key === "computer") return t("rail.thisComputer");
  const place = places?.find((one) => one.key === key);
  return place ? ownPlaceName(place) : "";
}

/** The line under a switch between two places: on, off, or why it can't be changed now. */
export function commandsLine(row: CommandsBetween, from: string, to: string): string {
  const keeper = row.to === "cloud" ? t("cloudSetup.myCloud") : to;
  switch (row.state) {
    case "asleep": return t("places.commands.asleep");
    case "outdated": return t("places.commands.outdated", { name: keeper });
    case "refused": return t("places.commands.refused", { name: keeper });
    case "unreached": return t("places.commands.unreached", { name: keeper });
    default: return row.on ? t("places.commands.on", { to }) : t("places.commands.off", { from, to });
  }
}
