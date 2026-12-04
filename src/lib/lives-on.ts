// Where a bot lives, as a page can tell: the person's places (This computer, My Cloud, the servers they saved by hand),
// whether a new bot can be made in each from here and how, and the moves that exist for one bot. Only facts the page
// really has: this computer's page reads its saved places and their state, My Cloud's page knows only the other place
// of the two together, and any other place's page knows none (one place, and nothing changes there).
import type { ServerState, ServerStatus } from "../../electron/server-status.mjs";
import type { PlacesTogetherState } from "./places-together";
import { byHand, type SavedServer } from "./saved-servers";

export type LivingPlaceKind = "this-computer" | "my-cloud" | "own-server";

/** Why a place can't take a new bot from here right now: a server's state as main checks it, one on a release from before
 * a page could be asked to make a bot (`old`), or the other of the two places together out of reach or asking for its
 * next update. */
export type PlaceBlock = Exclude<ServerState, "connected"> | "old" | "offline";

/** How a new bot is made there: on this page; by the other place of the two together (main opens it, it makes the bot);
 * or by the window opening that saved place, which then makes the bot. */
export type MakeThere = { by: "here" } | { by: "together" } | { by: "open"; id: string };

export interface LivingPlace {
  /** `computer`, `cloud`, or a saved server's id. */
  key: string;
  kind: LivingPlaceKind;
  /** The person's own name for it: a server's, or a workspace of this computer's own. None for This computer and My
   * Cloud, which have words of their own. */
  name: string | null;
  here: boolean;
  make: MakeThere | null;
  /** Why `make` is null now. */
  block?: PlaceBlock;
  /** When a server's state began (ms). */
  since?: number;
}

/** The page's own place: this computer's (under a workspace's own name, when it has one) or My Cloud's. Null on any other
 * place's page. */
export type PageOf = { kind: "computer"; name?: string | null } | { kind: "cloud" } | null;

/** The first release whose page makes a bot when the window opens it for one. */
export const MAKES_NEW_BOTS_SINCE = "0.1.165";

/** Whether `version` is older than `than`, by its numbers; an unreadable version is not called older. */
export function olderThan(version: string | null | undefined, than: string): boolean {
  const parts = (value: string) => value.replace(/^v/, "").split(/[.-]/).slice(0, 3).map((part) => Number.parseInt(part, 10));
  if (!version) return false;
  const a = parts(version), b = parts(than);
  if (a.some(Number.isNaN)) return false;
  for (let index = 0; index < 3; index++) if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) < (b[index] ?? 0);
  return false;
}

/** The other of the two places together, while the switch is on and main lists it. */
function joined(together: PlacesTogetherState | null): NonNullable<PlacesTogetherState["other"]> | null {
  return together?.on === true && together.other ? together.other : null;
}

function togetherPlace(other: NonNullable<PlacesTogetherState["other"]>): LivingPlace {
  const base = { key: other.home, kind: other.home === "cloud" ? "my-cloud" as const : "this-computer" as const, name: null, here: false };
  if (other.newBot === false) return { ...base, make: null, block: "old" };
  if (other.state === "offline") return { ...base, make: null, block: "offline" };
  return { ...base, make: { by: "together" } };
}

function serverPlace(entry: SavedServer, status: ServerStatus | undefined): LivingPlace {
  const base = { key: entry.id, kind: "own-server" as const, name: entry.name, here: false };
  if (!status) return { ...base, make: null, block: "checking" };
  if (status.state !== "connected") return { ...base, make: null, block: status.state, since: status.since };
  if (olderThan(status.version, MAKES_NEW_BOTS_SINCE)) return { ...base, make: null, block: "old" };
  return { ...base, make: { by: "open", id: entry.id } };
}

/** The person's places as this page knows them, the one on screen first. Fewer than two: nothing to choose or say. */
export function livingPlaces({ page, saved, status = [], together }: { page: PageOf; saved: readonly SavedServer[] | null; status?: readonly ServerStatus[]; together: PlacesTogetherState | null }): LivingPlace[] {
  if (!page) return [];
  const other = joined(together);
  if (page.kind === "cloud") {
    const here: LivingPlace = { key: "cloud", kind: "my-cloud", name: null, here: true, make: { by: "here" } };
    return other?.home === "computer" ? [here, togetherPlace(other)] : [here];
  }
  const places: LivingPlace[] = [{ key: "computer", kind: "this-computer", name: page.name?.trim() || null, here: true, make: { by: "here" } }];
  // My Cloud only while main says this account has one: a saved entry can outlive a Cloud that ended or was removed.
  const cloud = together?.available === true ? saved?.find((entry) => entry.home === true && Boolean(entry.origin)) : undefined;
  if (other?.home === "cloud") places.push(togetherPlace(other));
  else if (cloud) places.push({ key: "cloud", kind: "my-cloud", name: null, here: false, make: { by: "open", id: cloud.id } });
  for (const entry of saved?.filter(byHand) ?? []) places.push(serverPlace(entry, status.find((row) => row.id === entry.id)));
  return places;
}

/** A place that can't be reached now: a move to it can't start either. A server on an older release still takes one. */
export const unreachable = (place: LivingPlace): boolean => place.block !== undefined && place.block !== "old";

export type BotMove = { kind: "to-cloud" } | { kind: "home"; place: LivingPlace };

/** The moves that exist today for one bot of this page: Move to My Cloud for this bot alone (`toCloud`: main says it can
 * move now), and Make … my home for each server main offers it for, which moves every bot of this computer. Nothing
 * moves one bot back to this computer, or off a server. */
export function botMoves({ places, toCloud, offers }: { places: readonly LivingPlace[]; toCloud: boolean; offers: readonly string[] }): BotMove[] {
  const here = places.find((place) => place.here);
  if (here?.kind !== "this-computer" || places.length < 2) return [];
  const moves: BotMove[] = toCloud && places.some((place) => place.kind === "my-cloud") ? [{ kind: "to-cloud" }] : [];
  for (const place of places) if (place.kind === "own-server" && offers.includes(place.key)) moves.push({ kind: "home", place });
  return moves;
}

/** The place a bot of this page lives in: My Cloud once it moved there, else the page's own. */
export function homeOf(bot: { movedTo?: { state: string; team: { id: string } } | null }, places: readonly LivingPlace[], cloudTeam: string): LivingPlace | null {
  if (bot.movedTo?.state === "moved" && bot.movedTo.team.id === cloudTeam) return places.find((place) => place.kind === "my-cloud") ?? null;
  return places.find((place) => place.here) ?? null;
}
