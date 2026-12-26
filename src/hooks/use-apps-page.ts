import { useEffect, useRef } from "react";

import type { Action } from "@/state/store";

/** In a team's layout Apps is a page beside the list, so going to any other `place` closes it. */
export function useAppsPage(open: boolean, place: string, dispatch: (action: Action) => void): void {
  const openedAt = useRef<string | null>(null);
  useEffect(() => {
    if (!open) openedAt.current = null;
    else if (openedAt.current === null) openedAt.current = place;
    else if (openedAt.current !== place) dispatch({ type: "togglePlugins", open: false });
  }, [open, place, dispatch]);
}
