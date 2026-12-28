import { useEffect, useMemo, useSyncExternalStore } from "react";

import { unlessRefused } from "@/lib/admin-scope";
import { cloudAsleep, onCloudPower } from "@/lib/cloud-power";
import { useAdvancedMode } from "@/lib/interface-mode";
import type { RoutineCosts } from "../../shared/routine-cost";
import { api } from "./api";
import type { Action, AppState } from "./store";

/** Several frames arrive for one edit or one finished run. */
export const COSTS_SETTLE_MS = 500;
/** A run can finish just before its last turn is booked, so one without a cost is asked for again this often. */
export const COSTS_RETRY_MS = [2_000, 8_000];

const ROUTE = "/api/routine-costs";

let capsSaves = 0;
const capsListeners = new Set<() => void>();
const onCapsSaved = (listener: () => void) => { capsListeners.add(listener); return () => { capsListeners.delete(listener); }; };
const capsSavesNow = () => capsSaves;

/** Saved usage caps decide which projections warn, so the costs load again. */
export function usageCapsSaved(): void {
  capsSaves += 1;
  for (const listener of capsListeners) listener();
}

/** Loads what routines and their runs cost in Advanced mode, and again after a snapshot, a routine's edit, a run's end, a
 * save of the usage caps or a Cloud home's wake. Each load is a background read, so it never wakes a Cloud home. */
export function useRoutineCosts(state: AppState, dispatch: (action: Action) => void): void {
  const advanced = useAdvancedMode();
  const caps = useSyncExternalStore(onCapsSaved, capsSavesNow, capsSavesNow);
  const asleep = useSyncExternalStore(onCloudPower, cloudAsleep, () => false);
  const { routines, routineRuns, routineRunsSince } = state;
  const ready = advanced && !asleep && state.routinesLoadState === "ready";
  const edits = useMemo(() => routines.map((routine) => `${routine.id}:${routine.updatedAt}`).join(), [routines]);
  const last = useMemo(() => routineRuns.reduce((newest, run) => (run.finishedAt ?? 0) > newest.at ? { id: run.id, at: run.finishedAt! } : newest, { id: "", at: 0 }), [routineRuns]);
  useEffect(() => {
    if (!ready) return;
    let live = true, tries = 0;
    let timer: ReturnType<typeof setTimeout>;
    const again = () => {
      const wait = COSTS_RETRY_MS[tries++];
      if (live && wait !== undefined) timer = setTimeout(load, wait);
    };
    const load = () => void unlessRefused<RoutineCosts | null>(ROUTE, () => api<RoutineCosts>(ROUTE, { background: true }), null).then((costs) => {
      if (!live || !costs?.runs || !costs.routines) return;
      dispatch({ type: "routineCostsLoaded", costs });
      if (last.id && !costs.runs[last.id]) again();
    }, again);
    timer = setTimeout(load, COSTS_SETTLE_MS);
    return () => { live = false; clearTimeout(timer); };
  }, [ready, edits, last.id, last.at, routineRunsSince, caps, dispatch]);
}
