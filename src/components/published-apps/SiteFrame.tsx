import { useEffect, useState } from "react";

import { openExternalLink, ownerPageFrameUrl, ownerPageId } from "@/lib/app-links";
import { t } from "@/lib/i18n";
import { OWNER_PAGE_FRAME_SANDBOX, showable, SITE_FRAME_ALLOW, SITE_FRAME_SANDBOX } from "@/lib/published-apps";
import { useFramingBlock } from "./use-framing";

const LOAD_TIMEOUT_MS = 10_000;

/** A published site, live, in a sandboxed frame; or, when it can't be shown here (it refuses framing, asks for a login,
 * never loads, or is not a plain web address), a line saying so and Open in browser. */
export function SiteFrame({ url, title, loginOnly = false, attempt }: { url: string; title: string; loginOnly?: boolean; attempt: number }) {
  const ownerPage = ownerPageId(url) !== undefined;
  const ownerSrc = useOwnerPageFrame(ownerPage && !loginOnly ? url : null, attempt);
  const canFrame = !loginOnly && (ownerPage ? ownerSrc !== null : showable(url, window.location.origin));
  const block = useFramingBlock(canFrame && !ownerPage ? url : null, attempt);
  const [timedOut, setTimedOut] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    setTimedOut(false);
    setLoaded(false);
    const timer = setTimeout(() => setTimedOut(true), LOAD_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [url, attempt, ownerSrc]);

  if (!canFrame || block || (timedOut && !loaded)) {
    return (
      <div data-app-preview-fallback="" className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-[14px] font-medium text-ink">{t("publishedApps.preview.cantShow")}</p>
        <p className="max-w-sm text-[13px] text-ink-secondary">{t(loginOnly || block === "login" ? "publishedApps.preview.loginBody" : "publishedApps.preview.cantShowBody")}</p>
        <button type="button" className="ui-button ui-button-primary" onClick={() => void openExternalLink(url).catch(() => undefined)}>{t("webPanels.page.openInBrowser")}</button>
      </div>
    );
  }
  if (ownerPage && ownerSrc === undefined) return <div className="min-h-0 flex-1" />;
  return (
    <iframe
      key={`${url}:${attempt}`}
      data-app-preview-frame=""
      src={ownerSrc ?? url}
      title={title}
      sandbox={ownerPage ? OWNER_PAGE_FRAME_SANDBOX : SITE_FRAME_SANDBOX}
      allow={SITE_FRAME_ALLOW}
      referrerPolicy="no-referrer"
      onLoad={() => setLoaded(true)}
      className="min-h-0 w-full flex-1 border-0 bg-white"
    />
  );
}

/** An owner-only page's frame address, with a fresh one-time code for each try: undefined while it is asked for, null
 * when the server refuses. */
function useOwnerPageFrame(url: string | null, attempt: number): string | null | undefined {
  const [seen, setSeen] = useState<{ key: string; src: string | null } | null>(null);
  const key = `${url}:${attempt}`;
  useEffect(() => {
    if (!url) return;
    let current = true;
    void ownerPageFrameUrl(url).then((src) => { if (current) setSeen({ key, src }); });
    return () => { current = false; };
  }, [url, key]);
  return url !== null && seen?.key === key ? seen.src : undefined;
}
