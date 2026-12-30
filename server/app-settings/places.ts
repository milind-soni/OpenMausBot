// Where things are in the app, as a bot tells the person: only places from Settings' own index (shared/settings-places.ts),
// so a bot never sends someone to a menu that does not exist.
import { SETTINGS_HOW_TO_OPEN, SETTINGS_HOW_TO_OPEN_TEAM, SETTINGS_PLACES, type SettingsPlace, type SettingsPlaceId } from "../../shared/settings-places.ts";

const PLACES: readonly SettingsPlace[] = SETTINGS_PLACES;
const byId = new Map(PLACES.map((place) => [place.id, place]));

let teamLayout = () => false;
/** On a Team Cloud: whether its people have the simple team layout, whose places are named for it. */
export function namePlacesFor(team: () => boolean): void {
  teamLayout = team;
}

let leftOut: ReadonlySet<string> = new Set();
/** Places this server does not have: never listed and never found. */
export function leaveOutPlaces(ids: readonly SettingsPlaceId[]): void {
  leftOut = new Set(ids);
}
const here = (): SettingsPlace[] => PLACES.filter((place) => !leftOut.has(place.id));

const pathOf = (place: SettingsPlace): string => (teamLayout() ? place.teamPath ?? place.path : place.path);

function described(place: SettingsPlace): string {
  const team = teamLayout();
  const elsewhere = team ? undefined : place.simplePath;
  const advanced = team ? advancedOnlyPlace(place.id as SettingsPlaceId) : place.advanced;
  const notes = [
    ...(advanced ? [elsewhere ? `in Simple mode it is at ${elsewhere}` : `shown in Advanced mode; the switch is at the ${team ? "end of Settings → General" : "bottom of Settings"}`] : []),
    ...(place.only && !(team && place.teamPath) ? [`only in ${place.only}`] : []),
    ...(place.note ? [place.note] : []),
  ];
  return notes.length ? `${pathOf(place)} (${notes.join("; ")})` : pathOf(place);
}

/** Whether only Advanced mode shows the place, with nowhere for it in Simple. */
export function advancedOnlyPlace(id: SettingsPlaceId): boolean {
  const place = byId.get(id)!;
  return Boolean((place.advanced && !place.simplePath && !(teamLayout() && place.teamPath)) || (teamLayout() && place.teamAdvanced));
}

/** The place's path, with when only Advanced mode or one kind of place shows it. */
export const placePath = (id: SettingsPlaceId): string => described(byId.get(id)!);

/** The places whose words, path or id match `query`, best first. */
export function findPlaces(query: string, limit = 6): string[] {
  const words = query.toLowerCase().split(/[^\p{L}\p{N}&'-]+/u).filter((word) => word.length > 1);
  if (!words.length) return [];
  const phrase = words.join(" ");
  return here().map((place) => {
    const path = pathOf(place).toLowerCase();
    const whole = place.words.includes(phrase) || path.endsWith(phrase) ? 10 : 0;
    const score = words.reduce((sum, word) => sum + (place.words.includes(word) ? 3 : path.includes(word) || place.words.some((one) => one.includes(word)) ? 1 : 0), whole);
    return { place, score };
  }).filter((hit) => hit.score > 0).sort((a, b) => b.score - a.score).slice(0, limit).map((hit) => described(hit.place));
}

/** Every place, one per line, after how Settings opens: for directions no setting covers. */
export function placesList(): string {
  return [teamLayout() ? SETTINGS_HOW_TO_OPEN_TEAM : SETTINGS_HOW_TO_OPEN, ...here().map(described)].join("\n");
}
