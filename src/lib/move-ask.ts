// A bot asked in chat to move, as this computer's page draws its card: the places it can go to from where it lives
// (the same ones "Move to" lists), which one the card opens on, and what the card says once it no longer asks. The
// server keeps the card and main runs the move (server/host/move-asks-host.ts, electron/move-asks-main.mjs).
import { matchMovePlace, moveAskOutcome, suggestMovePlace, type MoveAskCard, type MovePlace } from "../../shared/move-ask.ts";
import { t } from "./i18n";
import { HERE, livesOnKey, MY_CLOUD, targetDetail, targetKind, type PlaceMoveState, type PlaceMoveTarget } from "./place-move";
import { ownId, placeKeyOf } from "../../shared/place-ids";
import type { Bot } from "@/state/store";

/** Where the card's bot lives, as this page knows it: `from` its place's key, `id` its own id there. `movable`: this
 * computer can move it, as it lives here or this computer's own line says it moved there. */
export function moveAskBot(bot: Pick<Bot, "id" | "movedTo">, bots: ReadonlyArray<Pick<Bot, "id" | "movedTo">>): { id: string; from: string; movable: boolean } {
  const key = placeKeyOf(bot.id), id = ownId(bot.id);
  return key ? { id, from: key, movable: bots.some((line) => line.id === id && livesOnKey(line) === key) } : { id, from: livesOnKey(bot) ?? HERE, movable: true };
}

/** The places a bot living on `from` can go to: this computer, My Cloud (`setup` while there is none), then the person's
 * servers and other computers, each with whether it can take a bot now. */
export function movePlaces(known: PlaceMoveState, from: string): MovePlace[] {
  const place = (target: PlaceMoveTarget): MovePlace => ({ key: target.key, kind: targetKind(target), name: target.name, state: target.state });
  const cloud = from === HERE ? known.more?.cloud : known.sources?.some((source) => source.key === MY_CLOUD && source.onward !== false) ? "ready" : null;
  return [
    ...(from === HERE ? [] : [{ key: HERE, kind: "this-computer", name: known.here?.name ?? t("place.local"), state: "ready" } as const]),
    ...(cloud && from !== MY_CLOUD ? [{ key: MY_CLOUD, kind: "my-cloud", name: t("cloudSetup.myCloud"), state: cloud } as const] : []),
    ...known.places.filter((target) => target.key !== from).map(place),
  ];
}

/** The place the card opens on: the one the person named or the best one that stays on; My Cloud's setup when there is no
 * place yet that could take the bot and they didn't name another, or none besides it. */
export function firstPlace(said: string | undefined, places: readonly MovePlace[]): MovePlace | null {
  const found = suggestMovePlace(said, places);
  if (found) return found;
  const setup = places.find((place) => place.state === "setup");
  return setup && (places.length === 1 || (said?.trim() ? matchMovePlace(said, places) === setup : !places.some((place) => place.state === "ready"))) ? setup : null;
}

export const placeName = (place: Pick<MovePlace, "kind" | "name">): string =>
  place.kind === "this-computer" ? t("place.local") : place.kind === "my-cloud" ? t("cloudSetup.myCloud") : place.name;

/** A place's second line in the card's list: why it can't take the bot now, or when a bot works there. */
export const placeDetail = (place: MovePlace): string =>
  place.kind === "this-computer" ? t("livesOn.where") : targetDetail({ key: place.key, kind: place.kind, name: place.name, state: place.state === "setup" ? "ready" : place.state });

export const moveAskTitle = (bot: string, place: Pick<MovePlace, "kind" | "name"> | null | undefined): string =>
  !place ? t("moveAsk.where", { bot }) : place.kind === "this-computer" ? t("placeMove.back.title", { bot }) : t("placeMove.confirm.title", { bot, place: placeName(place) });

/** The card's place as this computer's page knows it: another computer's app calls itself `computer`, which is not here. */
export function moveAskPlace(ask: Pick<MoveAskCard, "place" | "by">, here: string | undefined): (Pick<MovePlace, "kind" | "name"> & { key: string | null }) | null {
  const { place } = ask, mine = !ask.by || ask.by === here;
  if (!place) return null;
  if (place.key !== HERE) return place;
  return mine ? { ...place, kind: "this-computer" } : { ...place, key: null, kind: "home-computer" };
}

/** How the card ended or how it goes, in the person's language; null while it asks. `lives`: the bot is still where this
 * card moved it. */
export function moveAskLine(ask: Pick<MoveAskCard, "state">, place: Pick<MovePlace, "kind" | "name"> | null, bot: string, lives = false): string | null {
  const there = place && { key: "", ...place }, key = moveAskOutcome({ state: ask.state, ...(there ? { place: there } : {}) });
  if (ask.state === "moved" && lives) return t(place?.kind === "this-computer" ? "placeMove.line.doneBack" : "placeMove.line.done", { bot, place: place ? placeName(place) : "" });
  return key && t(key, { bot, place: !place ? "" : ask.state === "moved" && place.kind === "this-computer" ? place.name : placeName(place) });
}
