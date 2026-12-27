import { useEffect, useRef, useState } from "react";

import type { EngineLimitsReport } from "../../shared/limit-reset";
import { api, ApiError } from "@/state/api";
import { asAdmin } from "./admin-scope";

type RailReport = EngineLimitsReport & { workspaceRun: string };
const LIMITS = "/api/limit-resets";
const POLL_MS = 60_000;

// The desktop rail survives replacement of the workspace server at the same origin.
// Never seed a new workspace from the page-wide limit cache or join its pending reads.
export function useRailLimits(advanced: boolean) {
  const [report, setReport] = useState<RailReport | null>(null);
  const pending = useRef<AbortController | null>(null);

  async function request(run?: string, engine?: string) {
    if (!run && pending.current) return;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    const { signal } = controller;
    try {
      const next = engine
        ? await api<RailReport>(LIMITS + "/release?rail=1", { method: "POST", body: JSON.stringify({ engine, workspaceRun: run }), signal })
        : await asAdmin(LIMITS, () => api<RailReport>(LIMITS + "?rail=1" + (run ? "&refresh=1&run=" + encodeURIComponent(run) : ""),
          { background: !run, signal }), null);
      if (signal.aborted) return;
      if (!next?.workspaceRun || !Array.isArray(next.engines) || (run && next.workspaceRun !== run)) {
        setReport(null);
        return;
      }
      setReport(next);
    } catch (error) {
      if (signal.aborted) return;
      if (!run || (error instanceof ApiError && [401, 403, 409].includes(error.status))) setReport(null);
      if (engine) throw error;
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  }

  useEffect(() => {
    if (!advanced) return;
    const poll = () => { if (document.visibilityState !== "hidden") void request(); };
    poll();
    const timer = window.setInterval(poll, POLL_MS);
    document.addEventListener("visibilitychange", poll);
    return () => {
      pending.current?.abort();
      pending.current = null;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [advanced]);

  return { report, refresh: (run: string) => request(run), release: (run: string, engine: string) => request(run, engine) };
}
