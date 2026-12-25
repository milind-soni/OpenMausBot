import { useSyncExternalStore } from "react";

/** The one dialog a team's layout may have open. New bot asks through `setNewBotNameAsker` instead. */
export type TeamSheet = { kind: "share"; botId: string } | { kind: "conversation"; botId: string; threadId: string } | { kind: "group" } | { kind: "archived" } | { kind: "delete"; /** A bot's or a group chat's. */ id: string };

let shown: TeamSheet | null = null;
const listeners = new Set<() => void>();

export function openTeamSheet(sheet: TeamSheet | null): void {
  shown = sheet;
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const current = () => shown;

export function useTeamSheet(): TeamSheet | null {
  return useSyncExternalStore(subscribe, current, current);
}
