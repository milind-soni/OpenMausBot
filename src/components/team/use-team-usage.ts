import { useCallback, useEffect, useState } from "react";

import { api } from "@/state/store";
import type { UsageCapView } from "../UsageCaps";
import { thisMonth, type UsageByPerson } from "./team-page-data";

export interface TeamUsage {
  usage: UsageByPerson | null;
  failed: boolean;
  reload: () => void;
  setCaps: (caps: UsageCapView) => void;
}

/** What the team spent this month by person, and the limits on it, read as the page opens and when the person comes back to it. */
export function useTeamUsage(): TeamUsage {
  const [usage, setUsage] = useState<UsageByPerson | null>(null);
  const [failed, setFailed] = useState(false);
  const [asked, setAsked] = useState(0);
  const reload = useCallback(() => setAsked((count) => count + 1), []);
  useEffect(() => {
    let current = true;
    const { from, to } = thisMonth();
    void api<UsageByPerson>(`/api/usage?from=${from}&to=${to}&groupBy=user`, { background: true })
      .then((next) => { if (current) { setUsage(next); setFailed(false); } }, () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [asked]);
  useEffect(() => {
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, [reload]);
  const setCaps = useCallback((caps: UsageCapView) => setUsage((before) => before && { ...before, caps }), []);
  return { usage, failed, reload, setCaps };
}
