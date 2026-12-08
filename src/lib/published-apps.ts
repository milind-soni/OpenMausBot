import type { PublishedApp } from "../../shared/published-apps";
import { isAppOrigin } from "./web-panels";

/** Security: a published site is untrusted content. Its frame keeps the site's own origin (so it runs like a normal
 * site, with its own storage) and gets scripts, forms and new tabs, never the top window, downloads, pointer lock or
 * a way out of the sandbox. A site on the app's own origin is never framed (`showable`); an owner-only
 * page is the one exception, framed with OWNER_PAGE_FRAME_SANDBOX. */
export const SITE_FRAME_SANDBOX = "allow-scripts allow-same-origin allow-forms allow-popups";
/** Security: an owner-only page loads from the app's own address, so its frame never gets the app's origin. The server
 * also answers it with a CSP sandbox that keeps it in an opaque origin. */
export const OWNER_PAGE_FRAME_SANDBOX = "allow-scripts allow-forms allow-popups";
/** A card's small picture of the site: it only has to draw itself. */
export const SITE_THUMB_SANDBOX = "allow-scripts allow-same-origin";
/** What neither frame may ask the browser for. */
export const SITE_FRAME_ALLOW = "camera 'none'; microphone 'none'; geolocation 'none'; display-capture 'none'; clipboard-read 'none'; autoplay 'none'";

/** A plain web address that is not the app itself. */
export function showable(url: string, appOrigin: string): boolean {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  return !parsed.username && !parsed.password && !isAppOrigin(parsed.href, appOrigin);
}

export function appInitial(title: string): string {
  const first = [...title.trim()].find((character) => /[\p{L}\p{N}]/u.test(character));
  return first ? first.toLocaleUpperCase() : "·";
}

let known: readonly PublishedApp[] = [];
const listeners = new Set<() => void>();

/** The viewer's Published apps list as last loaded (at startup, by the Published apps page, or when a reply links a
 * site it doesn't hold yet): a link to one of these opens beside the chat, and a reply gets its preview card. */
export function rememberPublishedApps(apps: readonly PublishedApp[]): void {
  known = apps;
  for (const listener of listeners) listener();
}

export function knownPublishedApps(): readonly PublishedApp[] {
  return known;
}

export function onPublishedAppsChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The address of something a bot put online, or undefined when this build cannot read the one it was handed: a
 * record from the server, or a link a bot wrote, may carry a spelling `new URL` refuses. */
export function publishedAppUrl(value: string | null | undefined): URL | undefined {
  if (!value) return undefined;
  try { return new URL(value); } catch { return undefined; }
}

/** The app in the loaded list that this address is inside. */
export function knownPublishedApp(href: string): PublishedApp | undefined {
  const url = publishedAppUrl(href);
  if (!url) return undefined;
  return known.find((app) => {
    const base = publishedAppUrl(app.url);
    return base !== undefined && url.origin === base.origin && url.pathname.startsWith(base.pathname);
  });
}
