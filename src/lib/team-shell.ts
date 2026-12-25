import { useStoreSelector } from "@/state/store-select";
import { useAdvancedMode } from "./interface-mode";
import { teamShell } from "./team-layout";

/** Whether this page wears a team's own layout, following the team's switch and the person's mode. */
export function useTeamShell(): boolean {
  const advanced = useAdvancedMode();
  return useStoreSelector((state) => teamShell(state.config, advanced));
}
