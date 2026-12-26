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
import { isLoopbackHost, isProxied, provesSameOrigin, requestOrigin, type RequestAuth } from "../request-auth.ts";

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

/** A browser sends a cookie to every port of its host, and a bot's program can listen on one. Over https it is sent only
 * where that host's certificate is; a loopback host is the browser's own computer, as through an SSH tunnel. */
export function cookieKeptFromOtherPorts(origin: string | null): boolean {
  return origin !== null && (origin.startsWith("https://") || isLoopbackHost(origin.slice(origin.indexOf("://") + 3)));
}

/** The admin origin the operator named, as a link for a browser: null where its cookie would not be safe. */
export function adminLinkBase(adminOrigin = process.env.OMB_PLATFORM_ADMIN_ORIGIN): string | null {
  let origin: string;
  try { origin = new URL(adminOrigin?.trim() ?? "").origin; } catch { return null; }
  return cookieKeptFromOtherPorts(origin) ? origin : null;
}

/** Whether `url` is this server itself: any port of a host it is known by (`known`, and the admin origin), or a private
 * address with its own port or the admin origin's. Security: bots are kept off exactly these in the person's Chrome
 * (browser/extension/own-pages.ts), so a change is taken at no other. */
export function ownAddressMatcher(known: () => readonly (string | null | undefined)[], port: number, adminOrigin = () => process.env.OMB_PLATFORM_ADMIN_ORIGIN): (url: string) => boolean {
  const read = (value: string | null | undefined) => {
    try {
      const { hostname, port: named, protocol } = new URL(value?.trim() ?? "");
      return { host: hostname.toLowerCase().replace(/\.+$/, ""), port: named || (protocol === "https:" ? "443" : "80") };
    } catch { return null; }
  };
  return (url) => {
    const asked = read(url), admin = read(adminOrigin());
    if (!asked?.host) return false;
    if ([...known().map(read), admin].some((one) => one?.host === asked.host)) return true;
    return linkUrlRefusal(url, false) === "private-network" && (asked.port === String(port) || asked.port === admin?.port);
  };
}

/** Why a change to tenants is refused, and what the admin does about it. */
export const APP_CHANGE_REFUSALS = {
  forbidden: "Only an admin can change customers.",
  admin_origin_required: "Customers are changed only at this server's admin address (OMB_PLATFORM_ADMIN_ORIGIN). Open it there and sign in with a link made on the server.",
  https_required: "This page is open over plain http, so another program on the server could copy your sign-in. Open the server at its https address, or through an SSH tunnel to this computer, and sign in there with a link made on the server.",
  confirm_on_server: "This needs a sign-in made on the server. Run `openmausbot pair` there and open its link in this browser.",
  own_page_required: "Open this server at its own address: the one in OMB_PUBLIC_URL, or http://127.0.0.1 with the server's own port, through an SSH tunnel.",
} as const;
export type AppChangeRefusal = keyof typeof APP_CHANGE_REFUSALS;

/** Why this request may not change tenants from the app, or null when it may. Never a bearer token, a paired phone, a
 * member, another site, or a local program: a bot's shell is one, and gets no second way in beside the installation route.
 * Where the page is open comes before who is signed in, so nobody makes a link only to be sent elsewhere with it.
 * `reading`: a GET, which changes nothing and where a browser does not always prove its page. */
export function appChangeRefusal(req: IncomingMessage, auth: RequestAuth, options: { ownAddress(url: string): boolean; adminOrigin?: string; reading?: boolean }): AppChangeRefusal | null {
  if (!auth.scopes.includes("admin")) return "forbidden";
  const adminOrigin = (options.adminOrigin ?? process.env.OMB_PLATFORM_ADMIN_ORIGIN)?.trim();
  if (adminOrigin && !platformAdminReachable(req, adminOrigin)) return "admin_origin_required";
  const origin = requestOrigin(req);
  if (!cookieKeptFromOtherPorts(origin)) return "https_required";
  const atThisComputer = auth.kind === "loopback" && auth.desktopViewer === true;
  if (auth.kind === "loopback" ? !atThisComputer : !confirmedSession(auth)) return "confirm_on_server";
  if ((!options.reading && !provesSameOrigin(req)) || (!atThisComputer && !options.ownAddress(origin!))) return "own_page_required";
  return null;
}

/** An admin's browser signed in with a link made on the server. */
export function confirmedSession(auth: RequestAuth): boolean {
  if (auth.kind !== "session" || auth.via !== "cookie") return false;
  const { madeOnServer, token, installation, moveIn, audience } = auth.session;
  return madeOnServer === true && !token && !installation && !moveIn && audience !== "guest";
}
