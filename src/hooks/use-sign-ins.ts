import { useCallback, useEffect, useRef, useState } from "react";

import { reserveConnectionPage } from "@/lib/connector-oauth";
import { NeedsKey, signInPage, type SignInTarget } from "@/lib/team-apps";

const CHECK_MS = 2_500;
/** A sign-in page's link lapses after ten minutes (Composio's and the MCP sign-in's alike). */
const LAPSES_MS = 10 * 60_000;

export type SignInState =
  | { phase: "starting" }
  /** `url`: the browser refused to open the page by itself, so the person opens it. */
  | { phase: "waiting"; url?: string }
  | { phase: "failed"; reason: string | null };

export type ReservedPage = ReturnType<typeof reserveConnectionPage>;

/** The sign-ins this page is waiting for, by the connection they are for. A sign-in finishes in another tab, so it is
 * asked about every few seconds and at once when the person comes back. */
export function useSignIns(ended: (key: string, how: "connected" | "key") => void) {
  const [states, setStates] = useState<Record<string, SignInState>>({});
  const running = useRef(new Map<string, { stop: () => void; cancel?: () => Promise<unknown> }>());
  const latest = useRef(ended);
  latest.current = ended;
  const set = useCallback((key: string, state: SignInState | null) => setStates(({ [key]: _was, ...others }) => (state ? { ...others, [key]: state } : others)), []);

  useEffect(() => {
    const held = running.current;
    return () => { for (const { stop } of held.values()) stop(); held.clear(); };
  }, []);

  /** Call it in the click itself, or hand it the `page` a click reserved: a browser opens a tab only then. */
  const start = useCallback(async (key: string, target: SignInTarget, page: ReservedPage = reserveConnectionPage()): Promise<void> => {
    running.current.get(key)?.stop();
    let live = true, wake = () => {};
    const back = () => { if (document.visibilityState === "visible") wake(); };
    const stop = () => {
      live = false;
      page.cancel();
      wake();
      window.removeEventListener("focus", back);
      document.removeEventListener("visibilitychange", back);
    };
    const run = { stop, cancel: target.cancel };
    running.current.set(key, run);
    const finish = (state: SignInState | null) => {
      stop();
      if (running.current.get(key) === run) running.current.delete(key);
      set(key, state);
    };
    set(key, { phase: "starting" });
    try {
      const url = signInPage(await target.begin());
      if (!live) return;
      if (!url) return finish({ phase: "failed", reason: null });
      const opened = await page.open(url);
      if (!live) return;
      set(key, { phase: "waiting", ...(opened ? {} : { url }) });
      window.addEventListener("focus", back);
      document.addEventListener("visibilitychange", back);
      const until = Date.now() + LAPSES_MS;
      while (live && Date.now() < until) {
        await new Promise<void>((resolve) => { const timer = setTimeout(resolve, CHECK_MS); wake = () => { clearTimeout(timer); resolve(); }; });
        if (!live) return;
        const outcome = await target.check().catch(() => "waiting" as const);
        if (!live) return;
        if (outcome === "connected") { finish(null); latest.current(key, "connected"); return; }
        if (outcome !== "waiting") return finish({ phase: "failed", reason: outcome.failed });
      }
      finish({ phase: "failed", reason: null });
    } catch (error) {
      if (!live) return;
      if (error instanceof NeedsKey) { finish(null); latest.current(key, "key"); }
      else finish({ phase: "failed", reason: error instanceof Error ? error.message : String(error) });
    }
  }, [set]);

  const cancel = useCallback((key: string) => {
    const run = running.current.get(key);
    run?.stop();
    running.current.delete(key);
    void run?.cancel?.().catch(() => {});
    set(key, null);
  }, [set]);
  const fail = useCallback((key: string, reason: string) => set(key, { phase: "failed", reason }), [set]);
  const busy = useCallback((key: string) => set(key, { phase: "starting" }), [set]);

  return { states, start, cancel, fail, busy, clear: cancel };
}
