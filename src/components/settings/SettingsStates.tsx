import { useEffect, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { copyText } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { placeDiagnosis, type PlaceReach } from "@/lib/place-reach";
import { remoteAccessDiagnosisText } from "@/lib/remote-access-diagnosis";
import { serverFetch } from "@/lib/relay-server";
import { SLOT, SettingsRows } from "../SettingsPrimitives";

/** A card waiting on its place: two rows at their final height, after 200 ms; a line after 8 s. */
export function SettingsSkeletonCard({ place }: { place: string }) {
  const [shown, setShown] = useState(false);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const show = window.setTimeout(() => setShown(true), 200);
    const late = window.setTimeout(() => setSlow(true), 8_000);
    return () => { window.clearTimeout(show); window.clearTimeout(late); };
  }, []);
  return (
    <div data-settings-skeleton="" aria-busy="true" className={shown ? undefined : "invisible"}>
      <SettingsRows>
        <SkeletonRow /><SkeletonRow />
        {slow && <div role="status" className="px-4 py-3 text-[13px] leading-[18px] text-ink-secondary">{t("settings.state.stillLoading", { place })}</div>}
      </SettingsRows>
    </div>
  );
}

function SkeletonRow() {
  return (
    <div data-settings-skeleton-row="" className="flex min-h-16 flex-col justify-center gap-2 px-4 py-3">
      <span className="h-3 w-2/5 rounded-[4px] bg-ink/[0.06]" />
      <span className="h-2 w-[65%] rounded-[4px] bg-ink/[0.06]" />
    </div>
  );
}

/** A section's own loading state inside its card: two skeleton rows at their final height, never a spinner (§6.11). */
export function SettingsSkeletonRows() {
  return <div aria-busy="true" className="contents"><SkeletonRow /><SkeletonRow /></div>;
}

/** What the page itself can tell about its place not answering: its server stopped (a gateway answers for it), it
 * no longer takes this sign-in, or nothing answers at all. Null while asking, or when it answers after all. */
function usePageReach(asked: number): PlaceReach | null {
  const [reach, setReach] = useState<PlaceReach | null>(null);
  useEffect(() => {
    let live = true;
    const say = (next: PlaceReach | null) => { if (live) setReach(next); };
    void (async () => {
      try {
        const health = await serverFetch("/api/health", { cache: "no-store" });
        if (!health.ok) return say("not-running");
        const session = await serverFetch("/api/auth/session", { cache: "no-store", credentials: "same-origin" });
        say(session.status === 401 || session.status === 403 ? "access-removed" : null);
      } catch {
        say("not-answering");
      }
    })();
    return () => { live = false; };
  }, [asked]);
  return reach;
}

/** The place didn't answer: one card at the top of its pages, with why when the page can tell, what to do and Copy
 * diagnostics; your account and this app keep working. */
export function SettingsUnreachable({ place, onRetry }: { place: string; onRetry: () => void }) {
  const [asked, setAsked] = useState(0);
  const reach = usePageReach(asked);
  const diagnosis = reach ? placeDiagnosis({ name: place, reach, status: "offline" }) : null;
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  return (
    <SettingsRows icons>
      <div role="alert" data-settings-unreachable={reach ?? ""} className="flex min-h-11 items-center gap-3 px-4 py-3">
        <span className={SLOT}><AlertTriangle size={16} aria-hidden="true" className="text-warning" /></span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-[14px] leading-5 text-ink">{diagnosis?.headline ?? t("settings.state.unreachable", { place })}</span>
          {diagnosis?.next[0] && <span data-settings-unreachable-next="" className="text-[13px] leading-[18px] text-ink-secondary">{diagnosis.next[0]}</span>}
        </span>
        <button type="button" className="ui-button ui-button-md -my-1 shrink-0 rounded-full" onClick={() => { setAsked((n) => n + 1); onRetry(); }}>{t("settings.state.tryAgain")}</button>
      </div>
      {diagnosis && <div className="flex items-center gap-2 pb-3 pe-4 ps-[60px]">
        <button type="button" data-copy-diagnostics="" className="ui-button ui-button-sm" onClick={() => void copyText(remoteAccessDiagnosisText(diagnosis)).then((result) => { if (result !== "empty") setCopied(result); })}>
          {t("remote.diagnosis.copy")}
        </button>
        <span role="status" className="text-[12px] leading-4 text-ink-secondary">{copied === "copied" ? t("remote.diagnosis.copied") : copied === "failed" ? t("common.copyFailed") : t("remote.diagnosis.copyNote")}</span>
      </div>}
    </SettingsRows>
  );
}
