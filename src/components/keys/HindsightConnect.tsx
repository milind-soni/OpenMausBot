import { useEffect, useRef, useState } from "react";
import { CircleAlert, Loader2 } from "lucide-react";
import { cancelHindsightConnect, claimHindsightKey, hindsightConnectState, startHindsightConnect, type HindsightConnectState } from "@/lib/hindsight-connect";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";

const POLL_MS = 1_000;

const FAILURE: Partial<Record<Extract<HindsightConnectState, { state: "failed" }>["reason"], LocaleKey>> = {
  rejected: "hindsightConnect.rejected",
  unreachable: "hindsightConnect.unreachable",
  expired: "hindsightConnect.expired",
};

/** A quiet text action that reads the same beside the key field as in the rest of Settings. */
const QUIET = "shrink-0 cursor-pointer text-[13px] leading-5 text-ink-secondary hover:text-ink hover:underline disabled:opacity-50";

/** "Connect with Hindsight" beside the key field: opens Hindsight's connect page, waits for this computer's server to
 * receive and check the key, takes it once and hands it to `onKey`, which saves it exactly as a pasted key is saved. */
export function HindsightConnect({ onKey }: { onKey: (key: string) => Promise<void> }) {
  const [phase, setPhase] = useState<"idle" | "starting" | "waiting" | "saving">("idle");
  const [problem, setProblem] = useState<string | null>(null);
  const alive = useRef(true);
  const onKeyRef = useRef(onKey);
  onKeyRef.current = onKey;

  useEffect(() => {
    alive.current = true;
    // A connection started before this page was left open is picked up where it is; one approved meanwhile is claimed by the polling.
    void hindsightConnectState().then((now) => { if (alive.current && (now.state === "waiting" || now.state === "ready")) setPhase("waiting"); }, () => undefined);
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    if (phase !== "waiting") return;
    let busy = false;
    // A status reply still in flight when this wait ends (Cancel, a new attempt) must not act on its attempt.
    let stale = false;
    const timer = setInterval(() => {
      if (busy) return;
      busy = true;
      void hindsightConnectState().then(async (now) => {
        if (!alive.current || stale) return;
        if (now.state === "ready") {
          clearInterval(timer);
          setPhase("saving");
          try {
            await onKeyRef.current(await claimHindsightKey());
          } catch {
            if (alive.current) setProblem(t("hindsightConnect.failed"));
          }
          if (alive.current) setPhase("idle");
        } else if (now.state === "failed") {
          clearInterval(timer);
          setProblem(t(FAILURE[now.reason] ?? "hindsightConnect.failed"));
          setPhase("idle");
        } else if (now.state === "idle") {
          clearInterval(timer);
          setPhase("idle");
        }
      }, () => undefined).finally(() => { busy = false; });
    }, POLL_MS);
    return () => { stale = true; clearInterval(timer); };
  }, [phase]);

  const start = () => {
    if (phase === "starting" || phase === "saving") return;
    setPhase("starting");
    setProblem(null);
    startHindsightConnect().then(
      () => { if (alive.current) setPhase("waiting"); },
      () => { if (alive.current) { setProblem(t("hindsightConnect.openFailed")); setPhase("idle"); } },
    );
  };
  const cancel = () => {
    setPhase("idle");
    void cancelHindsightConnect().catch(() => undefined);
  };

  return (
    <div data-hindsight-connect-state={phase} className="flex min-w-0 flex-col gap-1.5">
      {phase === "waiting" || phase === "saving" ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] leading-5 text-ink-secondary">
          <span role="status" className="flex items-center gap-1.5">
            <Loader2 size={13} aria-hidden="true" className="animate-spin" />
            {t(phase === "saving" ? "hindsightConnect.saving" : "hindsightConnect.waiting")}
          </span>
          {phase === "waiting" && (
            <>
              <button type="button" data-hindsight-connect-again className="cursor-pointer text-accent-text hover:underline" onClick={start}>{t("hindsightConnect.openAgain")}</button>
              <button type="button" data-hindsight-connect-cancel className={QUIET} onClick={cancel}>{t("common.cancel")}</button>
            </>
          )}
        </div>
      ) : (
        <button type="button" data-hindsight-connect className="ui-button ui-button-md self-start rounded-full" disabled={phase === "starting"} onClick={start}>
          {t("hindsightConnect.button")}
        </button>
      )}
      {problem && <p role="alert" className="flex gap-1.5 text-[12px] leading-4 text-danger"><CircleAlert size={13} aria-hidden="true" className="mt-px shrink-0" /><span>{problem}</span></p>}
    </div>
  );
}
