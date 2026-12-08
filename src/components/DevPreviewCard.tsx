import { useCallback, useEffect, useRef, useState } from "react";
import { Eye, Globe, Loader2, RotateCw } from "lucide-react";

import type { DevPreviewCheck, DevPreviewLink, DevPreviewUnavailable } from "../../shared/dev-preview";
import { cn } from "@/lib/cn";
import { openDevPreview } from "@/lib/dev-preview";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { usePageVisible } from "@/lib/page-visible";
import { api } from "@/state/api";
import { useStoreDispatch } from "@/state/store-select";
import { ASK_CHIP, ASK_CHIP_IDLE } from "./AskCard";

/** How often a shown offer asks again whether its server still runs. */
export const DEV_PREVIEW_RECHECK_MS = 15_000;

const UNAVAILABLE_KEY: Record<DevPreviewUnavailable, LocaleKey> = {
  "browser-off": "chat.devPreview.browserOff",
  sandbox: "chat.devPreview.sandbox",
  cloud: "chat.devPreview.cloud",
  "omb-port": "chat.devPreview.ombPort",
  refused: "chat.devPreview.refused",
};

type Seen = { kind: "checking" } | { kind: "failed" } | { kind: "checked"; check: DevPreviewCheck };

/** `open`: the person pressed Open preview, so a dev server on their lent computer may open to the bots' browsers. */
export function devPreviewPath(botId: string, threadId: string, url: string, open = false): string {
  return `/api/bots/${encodeURIComponent(botId)}/browser/preview?${new URLSearchParams({ threadId, url, ...(open ? { open: "1" } : {}) })}`;
}

function statusLine(seen: Seen): string {
  if (seen.kind === "checking") return t("chat.devPreview.checking");
  if (seen.kind === "failed") return t("chat.devPreview.failed");
  const { check } = seen;
  if (check.state === "unavailable") return t(UNAVAILABLE_KEY[check.reason]);
  return t(check.state === "running" ? "chat.devPreview.running" : "chat.devPreview.stopped", { machine: check.machine });
}

/** Each dev server a thread's work started, under the reply that names it: its address and whether it still runs on the
 * thread's machine, with Open preview there. The page opens in the bot's own browser on that machine, which every
 * device's browser view shows, so the address keeps meaning that machine. */
export function DevPreviewCard({ botId, threadId, links }: { botId: string; threadId: string; links: readonly DevPreviewLink[] }) {
  return (
    <div data-dev-previews="" className="flex w-full flex-col items-start gap-2">
      {links.map((link) => <DevPreviewRow key={link.port} botId={botId} threadId={threadId} link={link} />)}
    </div>
  );
}

function DevPreviewRow({ botId, threadId, link }: { botId: string; threadId: string; link: DevPreviewLink }) {
  const dispatch = useStoreDispatch();
  const visible = usePageVisible();
  const [seen, setSeen] = useState<Seen>({ kind: "checking" });
  const asked = useRef(0);
  const shown = useRef(0);
  const ask = useCallback(async (opening = false): Promise<DevPreviewCheck | null> => {
    const ticket = ++asked.current;
    try {
      const check = await api<DevPreviewCheck>(devPreviewPath(botId, threadId, link.url, opening));
      if (ticket === asked.current) setSeen({ kind: "checked", check });
      return check;
    } catch {
      if (ticket === asked.current) setSeen({ kind: "failed" });
      return null;
    }
  }, [botId, threadId, link.url]);
  useEffect(() => {
    if (!visible) return;
    void ask();
    const timer = setInterval(() => void ask(), DEV_PREVIEW_RECHECK_MS);
    return () => { clearInterval(timer); asked.current++; shown.current++; };
  }, [ask, visible]);
  // An answer that arrives after the person left this chat opens nothing; a recheck on the timer meanwhile does not count.
  const open = async () => {
    const was = shown.current;
    const check = await ask(true);
    if (was === shown.current && check?.state === "running") openDevPreview(dispatch, botId, check.url);
  };
  const running = seen.kind === "checked" && seen.check.state === "running";
  const machine = seen.kind === "checked" ? seen.check.machine : null;
  const host = new URL(link.url).host;
  return (
    <div role="group" aria-label={host} data-dev-preview={link.url} data-state={seen.kind === "checked" ? seen.check.state : seen.kind}
      className="flex w-full max-w-md flex-wrap items-center gap-x-2 gap-y-1.5 rounded-xl border border-hairline/40 bg-panel px-3 py-2.5 text-sm max-md:max-w-none">
      <Globe size={16} className="shrink-0 text-ink-tertiary" aria-hidden="true" />
      <div className="min-w-0 flex-1 basis-40">
        <p dir="ltr" className="truncate text-start font-medium text-ink" title={link.url}>{host}</p>
        <p dir="auto" role="status" className="truncate text-[13px] text-ink-secondary">{statusLine(seen)}</p>
      </div>
      {running && machine ? (
        <button type="button" onClick={() => void open()} className={cn(ASK_CHIP, ASK_CHIP_IDLE, "shrink-0")}>
          <Eye size={14} aria-hidden="true" />{t("chat.devPreview.open", { machine })}
        </button>
      ) : (
        <button type="button" onClick={() => void ask()} disabled={seen.kind === "checking"} className={cn(ASK_CHIP, ASK_CHIP_IDLE, "shrink-0 disabled:opacity-60")}>
          {seen.kind === "checking" ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <RotateCw size={14} aria-hidden="true" />}
          {t("chat.devPreview.checkAgain")}
        </button>
      )}
    </div>
  );
}
