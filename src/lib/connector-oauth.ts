import { AUTHORIZATION_LINK_MS } from "../../shared/connect-link";
import { openExternalLink, safeHttpUrl } from "./app-links";

export interface PendingAuthorization {
  url: string;
  createdAt: number;
}

export function reusableConnectionUrl(page: PendingAuthorization | null | undefined, now = Date.now()): string | null {
  return page && now >= page.createdAt && now - page.createdAt < AUTHORIZATION_LINK_MS ? page.url : null;
}

/** Reserve the tab during the click, before an authorization request consumes the browser's user activation. */
export function reserveConnectionPage() {
  const appOpensLinks = Boolean(window.ogb);
  let page: Window | null = null;
  let navigated = false;
  let cancelled = false;
  if (!appOpensLinks) {
    try {
      page = window.open("", "_blank");
      if (page) page.opener = null;
    } catch {
      page?.close();
      page = null;
    }
  }
  return {
    async open(url: string): Promise<boolean> {
      if (cancelled) return false;
      if (appOpensLinks) {
        try {
          await openExternalLink(url);
        } catch {
          return false;
        }
        return !cancelled;
      }
      if (!page || page.closed) return false;
      const target = safeHttpUrl(url);
      if (!target) return false;
      try {
        page.location.replace(target);
        navigated = true;
        return true;
      } catch {
        return false;
      }
    },
    cancel() {
      cancelled = true;
      if (!navigated && page && !page.closed) page.close();
    },
  };
}
