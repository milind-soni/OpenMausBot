// The panel of a bot of another place opened in place here (src/lib/place-chat.ts): the same panel every bot has, read
// and changed at the bot's own place through this computer's server (server/places/place-proxy.ts). Inside it, the
// store's engines and routines are the place's own: its engines as the place offers them (src/lib/place-models.ts) by
// their ids there, and the routines of that one bot. A routine is made, changed, run or removed at the place, and the
// list read again after. Everything else in the store is this page's, as for any bot.
import { useMemo, useSyncExternalStore } from "react";
import { placeKeyOf, placeKeyOfFile, type PlaceKey } from "../../shared/place-ids";
import { api, ApiError } from "@/state/api";
import type { Routine, RoutineRun } from "@/lib/routines";
import type { Action, AppState, InstanceInfo } from "@/state/store";
import type { StoreSource } from "@/state/store-context";
import { t } from "./i18n";
import { ownEngineId, readPlaceModels, usePlaceModels } from "./place-models";
import { ownServerName } from "./places-together";

const placeRoutinesPath = (place: PlaceKey) => `/api/places/${place}/routines`;

interface Listed { routines: Routine[]; runs: RoutineRun[]; state: AppState["routinesLoadState"] }
const listed = new Map<string, Listed>();
const reading = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();
const tell = () => { for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const LOADING: Listed = { routines: [], runs: [], state: "loading" };

/** Reads the routines of the bot open in place (`botId` in this page's ids) from its place, as background work. */
export function readPlaceRoutines(botId: string): Promise<void> {
  const place = placeKeyOf(botId);
  if (!place) return Promise.resolve();
  const running = reading.get(botId);
  if (running) return running;
  const read = api<{ routines?: Routine[]; runs?: RoutineRun[] }>(`${placeRoutinesPath(place)}?bot=${encodeURIComponent(botId)}`, { background: true })
    .then((answer) => { listed.set(botId, { routines: answer.routines ?? [], runs: answer.runs ?? [], state: "ready" }); },
      () => { listed.set(botId, { ...(listed.get(botId) ?? LOADING), state: "error" }); })
    .finally(() => { reading.delete(botId); tell(); });
  reading.set(botId, read);
  return read;
}

/** The routine actions of the panel of `botId`, made at its place; anything else is this page's own. */
export async function placeRoutineAction(botId: string, action: Action): Promise<boolean> {
  const place = placeKeyOf(botId);
  if (!place) return false;
  const path = placeRoutinesPath(place);
  const routineOf = (id: string) => listed.get(botId)?.routines.some((routine) => routine.id === id) === true;
  switch (action.type) {
    case "createRoutine":
      if (action.input.botId !== botId) return false;
      await api(path, { method: "POST", body: JSON.stringify(action.input) });
      break;
    case "updateRoutine":
      if (!routineOf(action.routineId)) return false;
      await api(`${path}/${encodeURIComponent(action.routineId)}`, { method: "PATCH", body: JSON.stringify(action.patch) });
      break;
    case "deleteRoutine":
      if (!routineOf(action.routineId)) return false;
      await api(`${path}/${encodeURIComponent(action.routineId)}`, { method: "DELETE" });
      break;
    case "runRoutine":
      if (!routineOf(action.routineId)) return false;
      try {
        const { run } = await api<{ run: RoutineRun }>(`${path}/${encodeURIComponent(action.routineId)}/run`, { method: "POST", body: "{}" });
        action.onStarted?.(run);
      } catch (error) {
        if (!action.onError) throw error;
        action.onError(error);
      } finally { action.onSettled?.(); }
      break;
    default: return false;
  }
  await readPlaceRoutines(botId);
  return true;
}

/** Whether `path` (no query) reaches the place `place` through this computer's server: one of its bots, conversations
 * or files by the place's key, or one of its own lists. */
export function reachesPlace(path: string, place: PlaceKey): boolean {
  const parts = path.split("/");
  if (parts[1] !== "api") return false;
  if (parts[2] === "places") return parts[3] === place;
  if (parts[2] === "attachments") return placeKeyOfFile(decodeURIComponent(parts[3] ?? "")) === place;
  return (parts[2] === "bots" || parts[2] === "threads") && placeKeyOf(decodeURIComponent(parts[3] ?? "")) === place;
}

/** The requests the bot editor's parts make for the panel of `botId` open in place: each reaches its place, or is
 * refused here. A routine is saved at its place (and the list read again); a library skill is read there. Nothing the
 * panel asks of this computer's own server through here ever goes. */
export function placeEditorRequest(botId: string): typeof api {
  return async (path, init) => {
    const place = placeKeyOf(botId)!;
    const route = path.split("?")[0]!;
    const routine = /^\/api\/routines(?:\/([\w-]+))?$/.exec(route);
    if (routine) {
      const answer = await api(`/api/places/${place}/routines${routine[1] ? `/${encodeURIComponent(routine[1])}` : ""}`, init);
      void readPlaceRoutines(botId);
      return answer;
    }
    const skill = /^\/api\/skills-library\/([a-z0-9-]+)$/.exec(route);
    if (skill) return api(`/api/places/${place}/skills-library/${skill[1]}`, init);
    if (reachesPlace(route, place)) return api(path, init);
    const name = ownServerName(botId);
    throw new ApiError(name ? t("serverError.place.unsupportedAt", { place: name }) : t("serverError.place.unsupported"), 404, { code: "place_unsupported" });
  };
}

/** The place's engines by their own ids there: the ones a bot of that place names in its settings. */
const ownEngines = (place: PlaceKey, engines: readonly InstanceInfo[] | null): InstanceInfo[] =>
  (engines ?? []).map((engine) => ({ ...engine, instanceId: ownEngineId(place, engine.instanceId) }));

/** The store as the panel of the bot `botId` open in place sees it, over `main` (this page's own). `showError`: how a
 * routine change the place refused is said. */
export function usePlacePanelSource(main: StoreSource, botId: string, showError: (error: unknown) => void): StoreSource {
  const place = placeKeyOf(botId)!;
  const engines = usePlaceModels(place, botId, false);
  const routines = useSyncExternalStore(subscribe, () => listed.get(botId) ?? LOADING, () => LOADING);
  return useMemo(() => {
    const instances = ownEngines(place, engines);
    let seen: AppState | null = null, derived: AppState | null = null;
    const getState = () => {
      const state = main.getState();
      if (state !== seen || !derived) {
        seen = state;
        derived = { ...state, instances, routines: routines.routines, routineRuns: routines.runs, routinesLoadState: routines.state };
      }
      return derived;
    };
    const dispatch = (action: Action) => {
      if (action.type === "createRoutine" || action.type === "updateRoutine" || action.type === "deleteRoutine" || action.type === "runRoutine") {
        void placeRoutineAction(botId, action).catch(showError);
        return;
      }
      // The place's routines are read again after each change; none of them is this page's own to keep.
      if (action.type === "cancelRoutineRun" || action.type === "routinePatched") return;
      main.dispatch(action);
    };
    return {
      ...main, getState, dispatch, subscribe: main.subscribe,
      refreshInstances: () => readPlaceModels(place, { keep: true }),
      refreshModels: () => readPlaceModels(place, { keep: true }),
    };
  }, [main, place, botId, engines, routines, showError]);
}

export function resetPlacePanelForTest(): void {
  listed.clear();
  reading.clear();
}
