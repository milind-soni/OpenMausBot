import { useEffect, useRef, useState } from "react";
import { Check, Copy, Loader2, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { copyText, type CopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";

export const COPY_LOGIN_LINK_RESET_MS = 2200;

export interface CopyLoginLinkFeedback {
  status: CopyFeedback;
  trigger: (getUrl: () => string | Promise<string>) => void;
}

/**
 * Keeps copy feedback alive across UI transitions (e.g. initial sign-in button -> waiting panel)
 * when lifted into the parent sign-in component.
 */
export function useCopyLoginLinkFeedback(): CopyLoginLinkFeedback {
  const [status, setStatus] = useState<CopyFeedback>("idle");
  const timer = useRef<number | null>(null);
  const live = useRef(true);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, []);

  const trigger = (getUrl: () => string | Promise<string>) => {
    setStatus("idle");
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    void copyText(getUrl()).then((result) => {
      if (!live.current || result === "empty") return;
      setStatus(result === "copied" ? "copied" : "failed");
      timer.current = window.setTimeout(() => {
        timer.current = null;
        if (live.current) setStatus("idle");
      }, COPY_LOGIN_LINK_RESET_MS);
    });
  };

  return { status, trigger };
}

export function CopyLoginLinkButton({
  getUrl,
  disabled = false,
  busy = false,
  feedback,
  className,
}: {
  /** Returns the raw OAuth authorization URL (starting the local callback listener if needed), or "" if nothing to copy. */
  getUrl: () => string | Promise<string>;
  disabled?: boolean;
  busy?: boolean;
  feedback?: CopyLoginLinkFeedback;
  className?: string;
}) {
  const localFeedback = useCopyLoginLinkFeedback();
  const activeFeedback = feedback ?? localFeedback;
  const { status } = activeFeedback;

  const handleClick = () => {
    if (disabled || busy) return;
    activeFeedback.trigger(getUrl);
  };

  const label = t(status === "copied" ? "engineSetup.loginLinkCopied" : status === "failed" ? "common.copyFailed" : "engineSetup.copyLoginLink");
  return (
    <>
      <button
        type="button"
        disabled={disabled || busy}
        onClick={handleClick}
        aria-label={label}
        title={label}
        data-copy-login-link=""
        className={cn(
          "flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-control px-3 py-2 text-[12px] font-medium text-ink hover:bg-raised-hover disabled:cursor-wait disabled:opacity-70",
          className,
        )}
      >
        {busy ? <Loader2 size={14} className="animate-spin" />
          : status === "copied" ? <Check size={14} className="text-success" />
          : status === "failed" ? <X size={14} className="text-danger" />
          : <Copy size={14} />}
        <span>{label}</span>
      </button>
      <span aria-live="polite" className="sr-only">
        {status === "copied" ? t("engineSetup.loginLinkCopied") : status === "failed" ? t("common.copyFailed") : ""}
      </span>
    </>
  );
}
