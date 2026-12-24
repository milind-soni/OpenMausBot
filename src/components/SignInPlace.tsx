import { Check, Copy, X } from "lucide-react";
import { useCopyFeedback } from "@/lib/copy-text";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useWindowPlace, windowPlaceName } from "./WindowPlaceTitle";

/** The place whose page the desktop app shows when it is not this computer: an engine signed in here is signed in
 * there, while the provider's page opens in this computer's browser. Null on this computer's own page, in a browser,
 * and until main says which place the window shows. */
export function useRemoteSignInPlace(): string | null {
  const place = useWindowPlace();
  return place && !place.local ? windowPlaceName(place, undefined) : null;
}

/** Whether a link can still be opened once the click that asked for it is over: another place's page in the desktop app
 * has no bridge to this computer's browser, and Chromium blocks a late window.open as a popup. */
export function opensLinkLater(): boolean {
  return typeof window === "undefined" || !window.ogb || Boolean(window.ogb.openExternal);
}

/** Says, on another place's page, which browser the sign-in uses and where it is kept. */
export function SignInPlaceNote({ className }: { className?: string }) {
  const place = useRemoteSignInPlace();
  if (!place) return null;
  return <p data-sign-in-place className={cn("text-[12px] leading-relaxed text-ink-secondary", className)}>{t("engineSetup.signInSavedOn", { place })}</p>;
}

export function CopySignInLink({ link }: { link: string }) {
  const { state, copy } = useCopyFeedback(link);
  return (
    <button type="button" onClick={copy} data-copy-sign-in-link
      className="flex w-fit items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] font-medium text-ink-secondary hover:bg-control hover:text-ink">
      {state === "copied" ? <Check size={12} className="text-success" /> : state === "failed" ? <X size={12} className="text-danger" /> : <Copy size={12} />}
      {t(state === "copied" ? "engineSetup.copied" : state === "failed" ? "common.copyFailed" : "engineSetup.copyLink")}
    </button>
  );
}
