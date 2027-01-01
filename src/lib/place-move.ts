// One bot moved from this computer to a server of the person's own, as this computer's page knows it: the servers main
// says a bot can move to (and why not, for one that can't take it now), the moves under way, and the words for each.
// Main runs the move and decides everything (electron/place-move-main.mjs); the page names a bot and a place's key.
import { useSyncExternalStore } from "react";
import { t } from "./i18n";

/** `update`: on a release from before a server took one bot. `shared`: someone else can sign in there. `onward` false: a bot can
 * come back from there, but none begins to move there now. */
export interface PlaceMoveTarget { key: string; name: string; state: "ready" | "update" | "shared" | "offline"; onward?: false; kind?: "my-cloud" | "own-server" | "home-computer" }

export interface PlaceMoveView {
  bot: { id: string; name: string };
  to: { key: string; name: string };
  /** Only on a move from a place that is not this computer (to here, or carried on by this computer): where from. */
  from?: { key: string; name: string };
  /** `waiting`: the server can't be reached, and the move goes on when it can. `finishing`: at its switch, past cancelling.
   * `failed`: it tries again by itself. `refused`: it won't go until something changes. */
  state: "moving" | "waiting" | "finishing" | "cancelling" | "failed" | "refused" | "done";
  /** The phase it is at: copy, freeze (waiting for the bot to finish answering), final, check, switch, done. */
  step: string;
  cancel: boolean;
  progress?: { done: number; total: number };
  /** What happened and what to do, in the person's language; `detail` is what was answered, to copy. */
  error?: string;
  code?: string;
  detail?: string;
  /** Once it arrived on this computer: what was on where it came from and stays off here, by name. */
  offHere?: { webhooks: string[]; tools: string[] };
  /** Once it arrived on this computer with its code: brought to its folder here, or in a checkout of its own beside a folder that
   * could not be (`left`; `partly`: some of its files may have changed). `stayed`: it could not be put here. */
  project?: { how: "forward" | "own"; folder: string; left?: string; partly?: true } | { how: "stayed" };
}

/** `sources`: the places a bot can come back to this computer from (its servers, and My Cloud when there is one).
 * `here`: this computer, as other places name it. */
export interface PlaceMoveState { on: boolean; places: PlaceMoveTarget[]; moves: PlaceMoveView[]; sources?: PlaceMoveTarget[]; here?: { id?: string; name: string }; more?: PlaceMoveMore }

/** `cloud`: My Cloud as a place a bot of this computer goes to; `setup`, there is none yet. `asks`: the cards bots put up
 * to move that are on their way, each with its move once one runs. */
export interface PlaceMoveMore {
  cloud?: "ready" | "setup" | null;
  asks?: Array<{ id: string; botId: string; phase: string; to: { key: string; name: string }; move: PlaceMoveView | null }>;
}

/** What the confirm says besides that the bot moves: an AI the bot runs on that isn't signed in there, and a working
 * folder that is a path on this computer. */
export interface PlaceMoveFacts {
  bot: { id: string; name: string };
  to: { key: string; name: string };
  ai: { name: string; kind: string } | null;
  folder: string | null;
  /** The project in that folder, or in its folder where it is now: whether a yes takes it along, and the lines that say so.
   * `said`: those of what goes, in one language, which a card's yes carries. */
  code?: { goes: boolean; lines: string[]; said?: string[] } | null;
  /** Coming from a place that is not this computer: where from, and how many of its webhooks are on there. */
  from?: { key: string; name: string };
  webhooks?: number;
}

export interface PlaceMoveBridge {
  state(): Promise<PlaceMoveState>;
  facts(botId: string, key: string): Promise<PlaceMoveFacts | null>;
  start(botId: string, key: string): Promise<{ started: boolean }>;
  cancel(botId: string): Promise<{ cancelled: boolean; moves: PlaceMoveView[] }>;
  /** `botId`: that bot's move alone, as a line about one bot asks; without it every one that failed or stopped. */
  retry(botId?: string): Promise<{ moves: PlaceMoveView[] }>;
  seen(botId: string): Promise<{ moves: PlaceMoveView[] }>;
  open(key: string): Promise<{ opened: boolean }>;
  /** The person pressed Move on a card a bot put up: starts it, or throws why not. `code`: what the card said of the bot's
   * project that goes along; null, it stays. */
  ask?(card: { id: string; botId: string; bot: string; code: string[] | null }, key: string): Promise<{ accepted: boolean }>;
  onChanged(callback: () => void): () => void;
}

const OFF: PlaceMoveState = { on: false, places: [], moves: [] };
const bridge = (): PlaceMoveBridge | undefined => (typeof window === "undefined" || window.ogb?.remoteClient?.active ? undefined : window.ogb?.placeMove);

let known: PlaceMoveState = OFF, watching = 0, stop: (() => void) | null = null, reading = false, again = false;
const listeners = new Set<() => void>();

/** Asks main again; one read at a time, and a change that lands meanwhile is read after it. */
export function refreshPlaceMoves(): void {
  const page = bridge();
  if (!page) return;
  if (reading) { again = true; return; }
  reading = true;
  void page.state().then((next) => {
    const same = JSON.stringify(next) === JSON.stringify(known);
    if (!same) { known = next?.on ? next : OFF; for (const listener of listeners) listener(); }
  }, () => {}).finally(() => { reading = false; if (again) { again = false; refreshPlaceMoves(); } });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (watching++ === 0) {
    const off = bridge()?.onChanged(refreshPlaceMoves);
    window.addEventListener("focus", refreshPlaceMoves);
    stop = () => { off?.(); window.removeEventListener("focus", refreshPlaceMoves); };
    refreshPlaceMoves();
  }
  return () => { listeners.delete(listener); if (--watching === 0) { stop?.(); stop = null; } };
}

/** Where this computer's bots can move, and the moves under way: one read shared by every menu, row and line. Off in a
 * browser, on any other place's page, and while the switch is off. */
export function usePlaceMoves(): PlaceMoveState {
  return useSyncExternalStore(subscribe, () => known, () => OFF);
}

export function resetPlaceMovesForTest(): void { known = OFF; reading = false; again = false; }

/** The hold a server of the person's own is named by: `place-` and its key. */
const SERVER_TEAM = /^place-(s[0-9a-f]{8})$/;
/** The key of the server a bot of this page lives on now, once it moved there; null for any other bot. */
export function movedToPlace(bot: { movedTo?: { state: string; team: { id: string; name: string } } | null }): { key: string; name: string } | null {
  const key = bot.movedTo?.state === "moved" ? SERVER_TEAM.exec(bot.movedTo.team.id)?.[1] : undefined;
  return key ? { key, name: bot.movedTo!.team.name } : null;
}

/** This computer's key as a place of a move, and My Cloud's. */
export const HERE = "computer";
export const MY_CLOUD = "cloud";

/** The key of the place a bot of this page lives on now, once it moved to a server of the person's own or to My Cloud;
 * null for any other bot. */
export function livesOnKey(bot: { movedTo?: { state: string; team: { id: string; name: string } } | null }): string | null {
  if (bot.movedTo?.state !== "moved") return null;
  return bot.movedTo.team.id === "my-cloud" ? MY_CLOUD : movedToPlace(bot)?.key ?? null;
}

/** Whether this bot is one a move carries alone: never the helper every place has, the Chief of Staff, or a bot that
 * moved already. */
export const movesAlone = (bot: { defaultBot?: unknown; chiefOfStaff?: unknown; movedTo?: unknown; hidden?: unknown }): boolean =>
  !bot.defaultBot && !bot.chiefOfStaff && !bot.movedTo && !bot.hidden;

/** Why a server can't take a bot now; null when it can. */
export function targetLine(target: PlaceMoveTarget): string | null {
  if (target.state === "update") return t("placeMove.update", { place: target.name });
  if (target.state === "shared") return t("placeMove.shared", { place: target.name });
  if (target.state === "offline") return t("livesOn.offline");
  return null;
}

export const targetKind = (target: PlaceMoveTarget) => target.kind ?? (target.key === MY_CLOUD ? "my-cloud" as const : "own-server" as const);

/** A place's second line where a bot can go: why it can't take one now, or when a bot works there. */
export function targetDetail(target: PlaceMoveTarget): string {
  const kind = targetKind(target);
  if (kind === "my-cloud") return t("livesOn.cloud");
  return targetLine(target) ?? t(kind === "home-computer" ? "placeMove.homeComputer" : "livesOn.server");
}

const percentOf = (view: PlaceMoveView): number | null => (view.progress && view.progress.total > 0 ? Math.min(99, Math.floor(view.progress.done / view.progress.total * 100)) : null);

/** One move's line: how it goes, or what happened and what to do. A move here says "this computer", whatever name other
 * places know it by. */
export function placeMoveLine(view: PlaceMoveView): { kind: "sending" | "failed" | "done"; text: string } {
  const names = { bot: view.bot.name, place: view.to.name }, back = view.to.key === HERE;
  if (view.state === "done") return { kind: "done", text: back ? t("placeMove.line.doneBack", names) : t("placeMove.line.done", names) };
  if (view.state === "failed" || view.state === "refused" || view.state === "waiting") {
    const from = view.from ? { ...names, from: view.from.name } : null;
    return { kind: "failed", text: view.error ?? (from ? t(back ? "placeMove.line.failedHere" : "placeMove.line.failedRelay", from) : t("placeMove.line.failed", names)) };
  }
  if (view.state === "cancelling") return { kind: "sending", text: t(back ? "placeMove.line.cancellingHere" : "placeMove.line.cancelling", names) };
  if (view.state === "finishing") return view.error ? { kind: "failed", text: view.error } : { kind: "sending", text: t(back ? "placeMove.line.finishingHere" : "placeMove.line.finishing", names) };
  if (view.step === "freeze") return { kind: "sending", text: t("placeMove.line.waitingBot", names) };
  const percent = percentOf(view);
  if (back) return { kind: "sending", text: percent === null ? t("placeMove.line.movingHere", names) : t("placeMove.line.progressHere", { ...names, percent }) };
  return { kind: "sending", text: percent === null ? t("placeMove.line.moving", names) : t("placeMove.line.progress", { ...names, percent }) };
}

/** Where the code is of a bot that came back to this computer. */
export function codeCameLine(project: NonNullable<PlaceMoveView["project"]>, from: string): string {
  if (project.how === "stayed") return t("placeMove.line.codeStayed", { from });
  const { folder, left } = project;
  if (left) return t(project.partly ? "placeMove.line.codePartly" : "placeMove.line.codeLeft", { left, folder });
  return t(project.how === "forward" ? "placeMove.line.codeForward" : "placeMove.line.codeOwn", { folder });
}

/** The short words on the bot's own row while its move goes (its name is the row's already); null once it needs a
 * longer line (failed, can't go on, done). */
export function rowMoveText(view: PlaceMoveView): string | null {
  const place = view.to.name, here = view.to.key === HERE;
  if (view.state === "cancelling") return t("placeMove.row.cancelling");
  if (view.state === "finishing") return view.error ? null : here ? t("placeMove.row.finishingHere") : t("placeMove.row.finishing", { place });
  if (view.state !== "moving") return null;
  if (view.step === "freeze") return here ? t("placeMove.row.waitingBotHere") : t("placeMove.row.waitingBot", { place });
  const percent = percentOf(view);
  if (here) return percent === null ? t("placeMove.row.movingHere") : t("placeMove.row.progressHere", { percent });
  return percent === null ? t("placeMove.row.moving", { place }) : t("placeMove.row.progress", { place, percent });
}

/** The move a sidebar row is about: a bot of this computer's, its line after it moved, or (with every place in one list)
 * another place's row of a bot coming here from there. */
export function moveOfRow(moves: readonly PlaceMoveView[], bot: { id: string; placedFrom?: { id: string; place: { key: string } } }): PlaceMoveView | null {
  const placed = bot.placedFrom;
  return moves.find((move) => (placed ? move.bot.id === placed.id && move.from?.key === placed.place.key : move.bot.id === bot.id)) ?? null;
}
