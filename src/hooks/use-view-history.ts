import { useEffect, useSyncExternalStore } from "react";

import { currentPlace, EMPTY_VIEW_HISTORY, placeKey, placeOpens, recordPlace, stepIndex, type ViewHistory, type ViewPlace } from "@/lib/view-history";
import type { Action, AppState } from "@/state/store";

type PlaceOwners = Pick<AppState, "bots" | "groups">;
type Dispatch = (action: Action) => void;

let history: ViewHistory = EMPTY_VIEW_HISTORY;
/** The place a Back or Forward press is opening (`key`), until the screen shows it; `via`: what a room shows meanwhile
 * (the conversation it had: the other one opens when the server answers). */
let landing: { key: string; via: string | null } | null = null;
let latest: { state: PlaceOwners; dispatch: Dispatch } | null = null;
const listeners = new Set<() => void>();

function setHistory(next: ViewHistory): void {
  if (next === history) return;
  history = next;
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const getHistory = () => history;

/** Opens `place` the way the sidebar and the app's pages do. */
export function openPlace(state: PlaceOwners, dispatch: Dispatch, place: ViewPlace): void {
  switch (place.view) {
    case "chat": {
      const room = state.groups.find((group) => group.id === place.id);
      if (room) {
        dispatch({ type: "select", id: room.id });
        if (place.threadId && place.threadId !== room.threadId) dispatch({ type: "switchGroupTask", groupId: room.id, threadId: place.threadId });
        return;
      }
      const bot = state.bots.find((candidate) => candidate.id === place.id);
      if (!bot) return;
      if (place.threadId && place.threadId !== (bot.switchingTo ?? bot.threadId)) dispatch({ type: "switchTask", botId: bot.id, threadId: place.threadId });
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
    case "team-files": dispatch({ type: "showTeamFiles" }); return;
    case "announcements": dispatch({ type: "showAnnouncements" }); return;
  }
}

/** Goes one place back (-1) or forward (1), past places whose bot or room is gone. False when there is none. */
export function stepViewHistory(step: 1 | -1): boolean {
  if (!latest) return false;
  const { state, dispatch } = latest;
  const index = stepIndex(history, step, (place) => placeOpens(state, place));
  if (index === null) return false;
  const place = history.entries[index]!;
  const room = place.view === "chat" ? state.groups.find((group) => group.id === place.id) : undefined;
  landing = { key: placeKey(place), via: room ? placeKey({ view: "chat", id: room.id, threadId: room.threadId }) : null };
  setHistory({ ...history, index });
  openPlace(state, dispatch, place);
  return true;
}

/** Keeps the list of places the person opened, for Back and Forward. The app mounts it once. */
export function useRecordViewHistory(state: AppState, dispatch: Dispatch): void {
  const place = currentPlace(state);
  const key = placeKey(place);
  useEffect(() => { latest = { state, dispatch }; });
  useEffect(() => {
    if (!place) return;
    if (landing) {
      if (landing.key === key) { landing = null; return; }
      if (landing.via === key) return;
      landing = null;
    }
    setHistory(recordPlace(history, place));
    // `key` names the place: a new object for the same place is not a new place.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
}

/** Whether Back and Forward have somewhere to go. */
export function useViewHistorySteps(): { back: boolean; forward: boolean } {
  const current = useSyncExternalStore(subscribe, getHistory, getHistory);
  return { back: current.index > 0, forward: current.index < current.entries.length - 1 };
}

/** Starts from an empty history (tests). */
export function resetViewHistory(): void {
  history = EMPTY_VIEW_HISTORY;
  landing = null;
  latest = null;
  for (const listener of listeners) listener();
}
