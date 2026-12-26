import { useLayoutEffect } from "react";

import { useStoreSelector } from "@/state/store-select";
import { useAdvancedMode } from "./interface-mode";
import { teamShell } from "./team-layout";

/** Whether this page wears a team's own layout, following the team's switch and the person's mode. */
export function useTeamShell(): boolean {
  const advanced = useAdvancedMode();
  return useStoreSelector((state) => teamShell(state.config, advanced));
}

/** Marks the page while it wears the layout, for what every mode shares and draws in another way there: `team-look:` in a
 * component's classes, and the menus' measures. */
export function useTeamLook(on: boolean): void {
  useLayoutEffect(() => {
    if (!on) return;
    document.documentElement.dataset.teamLayout = "";
    return () => { delete document.documentElement.dataset.teamLayout; };
  }, [on]);
}
