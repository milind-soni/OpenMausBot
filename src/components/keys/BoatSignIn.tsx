import { useEffect, useRef, useState } from "react";
import { Check, CircleAlert, Loader2, TriangleAlert } from "lucide-react";
import type { BoatSignInOutcome, BoatSignInStatus } from "../../../shared/boat-sign-in";
import { cancelBoatSignIn, disconnectBoat, startBoatSignIn } from "@/lib/boat-sign-in";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { BoatMark } from "../BoatMark";

const OUTCOME: Partial<Record<BoatSignInOutcome, LocaleKey>> = {
  cancelled: "boatSignIn.cancelled",
  failed: "boatSignIn.failed",
  refused: "boatSignIn.refused",
  unreachable: "boatSignIn.unreachable",
  "not-saved": "boatSignIn.notSaved",
};

/** A quiet text action that reads the same in Settings and in the computer panel. */
const QUIET = "shrink-0 cursor-pointer text-[13px] leading-5 text-ink-secondary hover:text-ink hover:underline disabled:opacity-50";

const reason = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/** The primary way to connect a Boat account, above the key field of the Boat row: a button with Boat's mark, then, once
 * connected, the account, anything the person did not allow, and Disconnect. `keyShown` is the field or saved key below. */
export function BoatSignIn({ status, fieldShown, onConnected }: { status: BoatSignInStatus; fieldShown: boolean; onConnected?: () => void }) {
  const [busy, setBusy] = useState<"starting" | "cancelling" | "disconnecting" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const connected = status.state === "connected";
  const was = useRef(connected);
  useEffect(() => {
    if (connected && !was.current) onConnected?.();
    was.current = connected;
  }, [connected]);

  const run = (what: NonNullable<typeof busy>, action: () => Promise<unknown>, failed: LocaleKey | null) => {
    if (busy) return;
    setBusy(what);
    setProblem(null);
    void action().catch((cause) => setProblem(failed ? t(failed) : reason(cause))).finally(() => setBusy(null));
  };
  const start = () => run("starting", startBoatSignIn, "boatSignIn.openFailed");
  const waiting = status.pending === true || busy === "starting";
  const outcome = !waiting && !problem && status.last ? OUTCOME[status.last.outcome] : undefined;
  const missing = status.missingScopes ?? [];

  const button = (label: string) => (
    <button type="button" data-boat-sign-in className="ui-button ui-button-primary min-h-9 gap-2 self-start px-3.5" disabled={busy !== null} onClick={start}>
      {/* Boat's blue on the light button (Midnight), white on a dark or coloured one. */}
      <BoatMark size={16} className="in-data-[skin=midnight]:fill-[#263FA9] in-data-[skin=classic-midnight]:fill-[#263FA9]" />
      {label}
    </button>
  );

  return (
    <div data-boat-sign-in-state={waiting ? "waiting" : status.state} className="flex flex-col gap-2">
      {status.state !== "none" && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="flex min-w-[min(100%,12rem)] flex-1 items-start gap-1.5 text-[13px] leading-5 text-ink">
            {connected
              ? <Check size={14} aria-hidden="true" className="mt-[3px] shrink-0 text-success" />
              : <CircleAlert size={14} aria-hidden="true" className="mt-[3px] shrink-0 text-danger" />}
            <span data-boat-account className="min-w-0 break-words">
              {connected
                ? status.account ? t("boatSignIn.signedInAs", { account: status.account }) : t("boatSignIn.signedIn")
                : t("boatSignIn.ended")}
            </span>
          </span>
          <button type="button" data-boat-disconnect data-danger="" className={QUIET} disabled={busy !== null}
            onClick={() => run("disconnecting", disconnectBoat, null)}>
            {busy === "disconnecting" ? t("boatSignIn.disconnecting") : t("boatSignIn.disconnect")}
          </button>
        </div>
      )}
      {connected && status.keySaved && (
        <p data-boat-used className="text-[12px] leading-4 text-ink-secondary">{t(status.used ? "boatSignIn.usesSignIn" : "boatSignIn.usesKey")}</p>
      )}
      {connected && missing.length > 0 && (
        <p data-boat-missing className="flex gap-1.5 text-[12px] leading-4 text-warning">
          <TriangleAlert size={13} aria-hidden="true" className="mt-px shrink-0" />
          <span>{t("boatSignIn.missing", { scopes: missing.join(", ") })}</span>
        </p>
      )}
      {waiting ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] leading-5 text-ink-secondary">
          <span role="status" className="flex items-center gap-1.5">
            <Loader2 size={13} aria-hidden="true" className="animate-spin" />
            {t("boatSignIn.waiting")}
          </span>
          {status.pending && (
            <>
              <button type="button" className="cursor-pointer text-accent-text hover:underline" disabled={busy !== null} onClick={start}>{t("boatSignIn.openAgain")}</button>
              <button type="button" data-boat-cancel className={QUIET} disabled={busy !== null} onClick={() => run("cancelling", cancelBoatSignIn, null)}>{t("common.cancel")}</button>
            </>
          )}
        </div>
      ) : status.state === "none" ? button(t("boatSignIn.button"))
        : (status.state === "needs-sign-in" || missing.length > 0) ? button(t("boatSignIn.again"))
          : null}
      {problem && <p role="alert" className="flex gap-1.5 text-[12px] leading-4 text-danger"><CircleAlert size={13} aria-hidden="true" className="mt-px shrink-0" /><span>{problem}</span></p>}
      {outcome && <p data-boat-outcome={status.last?.outcome} role="status" className="text-[12px] leading-4 text-ink-secondary">{t(outcome)}</p>}
      {fieldShown && <p data-boat-or className="pt-1 text-[12px] leading-4 text-ink-secondary">{t("boatSignIn.orPaste")}</p>}
    </div>
  );
}
