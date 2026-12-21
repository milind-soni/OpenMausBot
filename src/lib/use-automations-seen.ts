import { useEffect, useRef } from "react";

import type { Action } from "@/state/store";

/** Leaving the Automations page marks its failed and missed runs seen: the person has looked, so the red dot on their
 * avatar goes out and only lights again for a newer problem. */
export function useAutomationsSeenOnLeave(activeView: string, dispatch: (action: Action) => void) {
  const previous = useRef(activeView);
  useEffect(() => {
    if (previous.current === "routines" && activeView !== "routines") dispatch({ type: "markAllRoutineRunsSeen" });
    previous.current = activeView;
  }, [activeView, dispatch]);
}
