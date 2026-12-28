// Every place of the person's own in the sidebar: what main lists as `places`
// (electron/own-places.mjs) as the sidebar draws it. Two or more places: the list is grouped under a small header per
// place. With `places` absent, or one place, nothing here applies and the sidebar is as it was.
import { activeLocale, t } from "./i18n";
import type { OwnPlace, OwnPlaceState, PlacesTogetherState } from "./places-together";
import { localizedRelativeTime } from "./relative-time";

const NONE: readonly OwnPlace[] = Object.freeze([]);
let last: { state: PlacesTogetherState | null; places: readonly OwnPlace[] } = { state: null, places: NONE };

/** The places the sidebar lists, this computer's among them: none unless main lists two or more that are on. A place
 * the person turned off on its own is named in Settings, never here. */
export function listedPlaces(state: PlacesTogetherState | null): readonly OwnPlace[] {
  if (state === last.state) return last.places;
  const on = state?.here === "computer" ? (state.places ?? []).filter((place) => !place.off) : [];
  const places = on.length >= 2 && on.some((place) => place.here) ? on : NONE;
  last = { state, places };
  return places;
}

/** The sidebar groups by place: the one list of two places (src/lib/one-list.ts) stands aside for it. */
export const placesListed = (state: PlacesTogetherState | null): boolean => listedPlaces(state).length > 0;

/** A place's name: a server's is the person's own; this computer and My Cloud have words of their own. */
export const placeName = (place: Pick<OwnPlace, "kind" | "name">): string => place.name ?? t(place.kind === "my-cloud" ? "cloudSetup.myCloud" : "rail.thisComputer");

export interface PlaceHealthLine {
  /** `on`: it answers. `off`: it does not just now (asleep, offline, signed out, outdated). `pulse`: on its way back. */
  dot: "on" | "off" | "pulse";
  /** The bots it gave last are drawn dimmed: nobody here knows how they are doing now. */
  dim: boolean;
  /** One plain line under its header; none while all is well. */
  line: string | null;
  /** What the line does when chosen: opens that place (to wake it, or to sign in), or Settings → Devices. */
  act: "open" | "devices" | null;
}

const WELL: PlaceHealthLine = { dot: "on", dim: false, line: null, act: null };

/** How a place is doing, in the header's words. Asleep and waking are a Cloud's ordinary day, never an error. */
export function placeHealth(place: Pick<OwnPlace, "kind" | "name" | "state" | "lastSeenAt">, now = Date.now()): PlaceHealthLine {
  const state: OwnPlaceState = place.state, name = placeName(place);
  switch (state) {
    case "ready": return WELL;
    case "asleep": return { dot: "off", dim: false, line: t("places.health.asleep"), act: null };
    case "waking": return { dot: "pulse", dim: false, line: t("places.health.waking"), act: null };
    case "reconnecting": return { dot: "pulse", dim: true, line: t("servers.state.reconnecting"), act: null };
    case "offline": return { dot: "off", dim: true, act: null,
      line: place.lastSeenAt ? t("places.health.offlineSeen", { when: localizedRelativeTime(place.lastSeenAt, activeLocale(), now) }) : t("places.health.offline") };
    case "signed-out": return { dot: "off", dim: true, line: place.kind === "my-cloud" ? t("together.state.signin") : t("places.health.signedOut", { name }), act: "open" };
    case "outdated": return { dot: "off", dim: true, line: t("places.health.outdated", { name }), act: "devices" };
  }
}

/** The sidebar once had a pill that narrowed the list to one place, kept in the window's session storage. The list now
 * always shows every place: a choice a window kept from before is dropped, never read. */
const OLD_FILTER_KEY = "omb.sidebar.place";
let forgotten = false;
export function forgetPlaceFilter(): void {
  if (forgotten) return;
  forgotten = true;
  try { window.sessionStorage.removeItem(OLD_FILTER_KEY); } catch {}
}

export function resetPlaceListForTest(): void {
  forgotten = false;
  last = { state: null, places: NONE };
}
