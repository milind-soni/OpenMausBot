import type { ConfigStatus } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import { teamLayoutEnabled } from "./feature-flags";
import { readAdvancedMode, useAdvancedMode } from "./interface-mode";

/** Whether this page wears a team's own layout: on a team's Cloud, in Simple mode, while the team keeps it on. */
export const teamShell = (config: Pick<ConfigStatus, "team" | "features"> | null | undefined, advanced = readAdvancedMode()): boolean =>
  !advanced && Boolean(config?.team) && teamLayoutEnabled(config);

export function useTeamShell(): boolean {
  const advanced = useAdvancedMode();
  return useStoreSelector((state) => teamShell(state.config, advanced));
}
