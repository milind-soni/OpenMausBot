// Who may be handed a tenant's keys, or end a tenant's access, and from where.
//
// Security: an admin token is not enough. It lives in provisioning services and scripts, and the app's API is public
// behind an edge, so a leaked one would give up every tenant's keys. The installation route therefore answers only on the
// server's own machine or on the admin origin the operator named (`mayMakeKeys`). An admin's browser may do the same from
// the app only when its sign-in was handed out by someone who already could: a pairing code asked for under that rule,
// exchanged straight into the browser's HttpOnly cookie (SessionRecord `madeOnServer`). An admin's token can make pairing
// codes from anywhere, so a cookie or a same-origin page alone proves nothing.
import type { IncomingMessage } from "node:http";

import { linkUrlRefusal } from "../browser/extension/url-check.ts";
import { isProxied, provesSameOrigin, requestOrigin, type RequestAuth } from "../request-auth.ts";

/** Provisioning tenants stays off the public origin: a request that came through a proxy, a socket or from another machine
 * is refused unless it arrived on the admin origin the operator named. */
export function platformAdminReachable(req: IncomingMessage, adminOrigin: string | undefined): boolean {
  if (!isProxied(req)) return true;
  const arrived = requestOrigin(req);
  if (!adminOrigin?.trim() || !arrived) return false;
  try { return new URL(arrived).origin === new URL(adminOrigin.trim()).origin; } catch { return false; }
}

/** Whether this request could itself be issued a tenant's keys by the installation route. */
export function mayMakeKeys(req: IncomingMessage, auth: RequestAuth, adminOrigin = process.env.OMB_PLATFORM_ADMIN_ORIGIN): boolean {
  if (!auth.scopes.includes("admin") || !platformAdminReachable(req, adminOrigin)) return false;
  return auth.kind === "loopback" ? auth.trust !== "service" && auth.companionDevice === undefined
    : !auth.session.installation && !auth.session.moveIn && auth.session.audience !== "guest";
}

/** Whether `url` is this server itself, under any address it is known by. */
export function ownAddressMatcher(origins: () => readonly (string | null | undefined)[]): (url: string) => boolean {
  const hostOf = (value: string) => { try { return new URL(value).hostname.toLowerCase().replace(/\.+$/, ""); } catch { return ""; } };
  return (url) => {
    const host = hostOf(url);
    return host !== "" && origins().some((origin) => !!origin && hostOf(origin) === host);
  };
}

/** `confirm_on_server`: an admin whose sign-in was not made on the server; `own_page_required`: not this server's own page
 * at an address it knows, which bots are kept off in the person's Chrome; `admin_origin_required`: the operator named
 * another origin for this. */
export type AppChangeRefusal = "forbidden" | "confirm_on_server" | "own_page_required" | "admin_origin_required";

/** Why this request may not change tenants from the app, or null when it may. Never a bearer token, a paired phone, a
 * member, another site, or a local program: a bot's shell is one, and gets no second way in beside the installation route.
 * `reading`: a GET, which changes nothing and where a browser does not always prove its page. */
export function appChangeRefusal(req: IncomingMessage, auth: RequestAuth, options: { ownAddress(url: string): boolean; adminOrigin?: string; reading?: boolean }): AppChangeRefusal | null {
  if (!auth.scopes.includes("admin")) return "forbidden";
  const atThisComputer = auth.kind === "loopback" && auth.desktopViewer === true;
  if (auth.kind === "loopback" ? !atThisComputer : !confirmedSession(auth)) return "confirm_on_server";
  if (!options.reading && !provesSameOrigin(req)) return "own_page_required";
  const adminOrigin = (options.adminOrigin ?? process.env.OMB_PLATFORM_ADMIN_ORIGIN)?.trim();
  if (adminOrigin && !platformAdminReachable(req, adminOrigin)) return "admin_origin_required";
  const origin = requestOrigin(req);
  // A private address is one the person's Chrome never opens for a server's bots (url-check.ts).
  if (!atThisComputer && !(origin && (options.ownAddress(origin) || linkUrlRefusal(origin, false) !== null))) return "own_page_required";
  return null;
}

/** An admin's browser signed in with a link made on the server. */
export function confirmedSession(auth: RequestAuth): boolean {
  if (auth.kind !== "session" || auth.via !== "cookie") return false;
  const { madeOnServer, token, installation, moveIn, audience } = auth.session;
  return madeOnServer === true && !token && !installation && !moveIn && audience !== "guest";
}
