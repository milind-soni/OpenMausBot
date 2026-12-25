import { useLayoutEffect, useSyncExternalStore, type Dispatch } from "react";

import type { Action, AppSettingsSection } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useTeamPeople } from "@/state/team-people";
import { useTeamShell } from "./team-shell";

/** The parts of the Team page a link can land on. */
export type TeamPagePart = "people" | "bots" | "spending";

let wanted: TeamPagePart | null = null;
const listeners = new Set<() => void>();
const set = (part: TeamPagePart | null) => { wanted = part; for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

/** Opens the Team page, at one of its parts when it is named. */
export function openTeamPage(dispatch: Dispatch<Action>, part?: TeamPagePart): void {
  set(part ?? null);
  dispatch({ type: "showTeam" });
}

/** The part a link asked for, until the page says it is there. */
export function useTeamPagePart(): [TeamPagePart | null, () => void] {
  return [useSyncExternalStore(subscribe, () => wanted, () => wanted), arrived];
}
const arrived = () => set(null);

/** The Settings pages a team's layout keeps on its Team page. */
const MOVED: Partial<Record<AppSettingsSection, TeamPagePart>> = { people: "people", botAccess: "bots", usage: "spending" };

/** Whether what was asked of Settings lives on the Team page here, which it then opens in its place. Only its Owner and
 * Admins have that page. */
export function useOnTeamPage(): boolean {
  const dispatch = useStoreDispatch();
  const shell = useTeamShell(), admin = useTeamPeople()?.admin === true;
  const part = useStoreSelector((state) => MOVED[state.appSettingsSection]);
  const moved = shell && admin && part !== undefined;
  useLayoutEffect(() => { if (moved) openTeamPage(dispatch, part); }, [moved, part, dispatch]);
  return moved;
}
