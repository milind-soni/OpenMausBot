import { useEffect, useSyncExternalStore } from "react";

import { currentPlace, dropPlace, EMPTY_VIEW_HISTORY, placeKey, placeOpens, placeSettled, recordPlace, roomThreadShown, stepIndex, type PlaceState, type ViewHistory, type ViewPlace } from "@/lib/view-history";
import { isNewChatThread } from "@/state/new-chat";
import type { Action, AppState } from "@/state/store";

type PlaceOwners = Pick<AppState, "bots" | "groups" | "forkPanel" | "config">;
type Dispatch = (action: Action) => void;
type Steps = { back: boolean; forward: boolean };

const NO_STEPS: Steps = { back: false, forward: false };

let history: ViewHistory = EMPTY_VIEW_HISTORY;
let steps: Steps = NO_STEPS;
/** The place a Back or Forward press is opening (`key`), until the screen shows it for good. `via`: what the screen shows
 * if the bot or room keeps the conversation it had (a room meanwhile, until the server answers; a bot when opening the
 * other one fails). `to`: its index. `from`: the last index the screen showed for good, to go back to when it fails (a press
 * made while another is still opening keeps the first one's). `step`: the press's direction. `arrived`: the screen showed
 * `key` while opening. */
let landing: { key: string; via: string | null; to: number; from: number; step: 1 | -1; arrived: boolean } | null = null;
/** The place and settled state the recorder last saw: it runs after every render and acts only when they change. */
let seen: string | null = null;
let latest: { state: PlaceOwners; dispatch: Dispatch } | null = null;
const listeners = new Set<() => void>();

/** Back and Forward are on only where a press would open something: places whose bot or room is gone don't count. */
function refreshSteps(): void {
  const opens = (place: ViewPlace) => !latest || placeOpens(latest.state, place);
  const back = stepIndex(history, -1, opens) !== null, forward = stepIndex(history, 1, opens) !== null;
  if (back === steps.back && forward === steps.forward) return;
  steps = { back, forward };
  for (const listener of listeners) listener();
}

function setHistory(next: ViewHistory): void {
  if (next === history) return;
  history = next;
  refreshSteps();
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const getSteps = () => steps;

/** Opens `place` the way the sidebar and the app's pages do. */
export function openPlace(state: PlaceOwners, dispatch: Dispatch, place: ViewPlace): void {
  switch (place.view) {
    case "chat": {
      const room = state.groups.find((group) => group.id === place.id);
      if (room) {
        dispatch({ type: "select", id: room.id });
        // With the feed, the store opens a room's thread beside or over the feed instead of switching the room's thread.
        if (place.threadId && place.threadId !== roomKeptThread(state, room)) dispatch({ type: "switchGroupTask", groupId: room.id, threadId: place.threadId });
        return;
      }
      const bot = state.bots.find((candidate) => candidate.id === place.id);
      if (!bot) return;
      if (isNewChatThread(place.threadId)) dispatch({ type: "newTask", botId: bot.id, ...(place.projectId ? { projectId: place.projectId } : {}) });
      else if (place.threadId && place.threadId !== (bot.switchingTo ?? bot.threadId)) dispatch({ type: "switchTask", botId: bot.id, threadId: place.threadId });
      else dispatch({ type: "select", id: bot.id });
      return;
    }
    case "web-panel":
      if (place.id) dispatch({ type: "showWebPanel", id: place.id });
      return;
    case "routines": dispatch({ type: "showRoutines" }); return;
    case "files": dispatch({ type: "showFiles" }); return;
    case "team-map": dispatch({ type: "showTeamMap" }); return;
    case "published-apps": dispatch({ type: "showPublishedApps" }); return;
    case "skill-burgers": dispatch({ type: "showSkillBurgers" }); return;
    case "team": dispatch({ type: "showTeam" }); return;
    case "team-files": dispatch({ type: "showTeamFiles" }); return;
    case "announcements": dispatch({ type: "showAnnouncements" }); return;
  }
}

/** The place a bot or room shows when it keeps the conversation it has now. */
function keptPlace(state: PlaceOwners, place: ViewPlace): string | null {
  if (place.view !== "chat") return null;
  const room = state.groups.find((group) => group.id === place.id);
  if (room) return placeKey({ view: "chat", id: room.id, threadId: roomKeptThread(state, room) });
  const bot = state.bots.find((candidate) => candidate.id === place.id);
  return bot && !isNewChatThread(place.threadId) ? placeKey({ view: "chat", id: bot.id, threadId: bot.threadId }) : null;
}

/** The thread a room shows right after it is selected: none over a feed (selecting closes the open one), else its own. */
function roomKeptThread(state: PlaceOwners, room: AppState["groups"][number]): string | undefined {
  return roomThreadShown({ ...state, forkPanel: null }, room);
}

/** Opens the next place one step from `base` that can still be opened. `from`: where to go back to if it fails. */
function stepFrom(base: ViewHistory, step: 1 | -1, from: number): boolean {
  if (!latest) return false;
  const { state, dispatch } = latest;
  const index = stepIndex(base, step, (place) => placeOpens(state, place));
  if (index === null) return false;
  const place = base.entries[index]!;
  // A place already on screen and settled opens nothing new: it is where the next press starts from.
  landing = seen === `true:${placeKey(place)}` ? null : { key: placeKey(place), via: keptPlace(state, place), to: index, from, step, arrived: false };
  setHistory({ ...base, index });
  openPlace(state, dispatch, place);
  return true;
}

/** Goes one place back (-1) or forward (1), past places whose bot or room is gone. False when there is none. */
export function stepViewHistory(step: 1 | -1): boolean {
  return stepFrom(history, step, landing?.from ?? history.index);
}

/** Keeps the list of places the person opened, for Back and Forward. The app mounts it once. */
export function useRecordViewHistory(state: PlaceState, dispatch: Dispatch): void {
  const place = currentPlace(state);
  const key = placeKey(place);
  const settled = placeSettled(state);
  useEffect(() => { latest = { state, dispatch }; });
  useEffect(() => { refreshSteps(); }, [state.bots, state.groups]);
  useEffect(() => {
    const now = `${settled}:${key}`;
    if (now === seen) return;
    seen = now;
    if (!place) return;
    if (landing) {
      if (landing.key === key) {
        if (settled) landing = null;
        else landing.arrived = true;
        return;
      }
      // Only a settled screen tells a failed open apart: opening the kept conversation itself also shows it, still opening.
      if (landing.via === key && settled) {
        // Opening it failed (gone, say) and the bot kept its conversation: the place is dropped, and the same press goes on
        // past it; with nothing there, the history is back where the press came from, nothing new recorded.
        if (landing.arrived) {
          const { to, from, step } = landing;
          landing = null;
          const dropped = dropPlace(history, to, from);
          // After the drop, the places before `to` keep their index and the ones after it move down by one.
          if (!stepFrom({ ...dropped, index: step < 0 ? to : to - 1 }, step, dropped.index)) setHistory(dropped);
        }
        return;
      }
      landing = null;
    }
    setHistory(recordPlace(history, place));
  });
}

/** Whether Back and Forward have somewhere to go. */
export function useViewHistorySteps(): Steps {
  return useSyncExternalStore(subscribe, getSteps, getSteps);
}

/** Starts from an empty history (tests). */
export function resetViewHistory(): void {
  history = EMPTY_VIEW_HISTORY;
  steps = NO_STEPS;
  landing = null;
  seen = null;
  latest = null;
  for (const listener of listeners) listener();
}
