// Loopback requests (Host and Origin both loopback) or paired sessions (bearer, cookie, stream ticket); a session swaps the loopback rule for same-origin (CSRF) and a scope check.
// Browsers never get loopback trust: a page a bot opens is a browser on this machine too.
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { normalizeClientPlatform, type SessionClientPlatform } from "../shared/session-device.ts";
import type { SessionEndCode } from "../shared/session-end.ts";

import { headerValue, parseCookies, platformBearer, secureTokenMatch } from "./request-credentials.ts";
export { parseCookies } from "./request-credentials.ts";
import { BOT_PROFILE_PATCH_FIELDS } from "./bot-profile.ts";
import { LICENSE_PROOF_HEADER } from "./license-proof.ts";
import type { Scope, SessionRecord, SessionRegistry, TicketPurpose } from "./sessions.ts";
import { denyReason as companionDenial, isCompanionNotice, isNativeConsentRoute, isSpeechRegistration } from "../companion/src/routes.ts";
import type { ServerTextParams } from "../shared/server-text.ts";
import { userError, type UserError, type UserErrorKey } from "./user-errors.ts";

/** `owner`: the machine's owner. `service`: a shared server where every bot's shell is a loopback caller too,
 * so loopback without a session may reach only SERVICE_ALLOW. */
export type LoopbackTrust = "owner" | "service";

export type RequestAuth =
  | {
    kind: "loopback"; scopes: readonly Scope[]; trust?: "service";
    /** Set only on the verified companion-token path: the sidecar's id for the phone that authenticated. */
    companionDevice?: string;
    /** Set only when the desktop's capability came from no browser page: the app's own main process (move-back.ts). */
    desktopMain?: true;
    /** Set only for a person at this computer: the desktop app's own window or main process with its verified capability,
     * or, on a development server run from source, this machine's own browser. Never a phone, a proxy or another machine. */
    desktopViewer?: true;
  }
  | {
    speechDevice?: string;
    speechHost?: string;
    kind: "session"; session: SessionRecord; via: "bearer" | "cookie" | "ticket"; scopes: readonly Scope[];
    /** Set only on a browser link ticket: the copy of MausBot the ticket was issued to. */
    installation?: string;
  };

export interface RequestAuthResult {
  auth: RequestAuth | null;
  status: 401 | 403;
  error: string;
  errorKey?: UserErrorKey;
  errorParams?: ServerTextParams;
  /** Why a presented bearer, cookie or browser link ticket no longer authenticates; `browser_link_ticket` for a link ticket
   * that is unknown, spent or expired. Absent on every other refusal. */
  code?: SessionEndCode | "browser_link_ticket";
}

const SESSION_END_KEYS = {
  session_expired: "serverError.auth.sessionExpired", session_unknown: "serverError.auth.sessionExpired",
  session_role_changed: "serverError.auth.roleChanged", session_revoked: "serverError.auth.sessionExpired",
  installation_removed: "serverError.auth.installationRemoved", team_left: "serverError.auth.teamLeft",
} as const satisfies Record<SessionEndCode, UserErrorKey>;

const LOOPBACK_SCOPES: readonly Scope[] = ["admin", "client"];
const SERVICE_SCOPES: readonly Scope[] = ["client"];

/** What a `service`-trust loopback caller may reach: health and identity, the cloud Slack worker's routes (it
 * shares the workspace's network namespace), and the turn-scoped capability routes, whose bearer the handler checks.
 *
 * A bot's shell is a loopback caller too. With a relay token configured
 * (`OMB_SLACK_RELAY_TOKEN`), the worker's five mutation routes (SLACK_RELAY_ROUTES) answer a session-less loopback
 * caller only with the matching `x-openmausbot-relay-token` header; without one they stay open to it as before. */
export const SERVICE_ALLOW: ReadonlyArray<{ methods: readonly string[]; path: RegExp }> = [
  { methods: ["GET"], path: /^\/api\/health$/ },
  { methods: ["GET"], path: /^\/api\/health\/engines$/ }, // a count: deploy/update.sh checks the server can still start a bot
  { methods: ["GET"], path: /^\/api\/auth\/session$/ },
  { methods: ["GET"], path: /^\/api\/edition$/ },
  { methods: ["GET"], path: /^\/api\/brand$/ },
  { methods: ["GET"], path: /^\/api\/seats$/ }, // a number: the MausBot connector on the same server reads it
  { methods: ["GET"], path: /^\/api\/bots$/ },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/messages$/ },
  { methods: ["GET"], path: /^\/api\/attachments\/[\w.-]+$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/tasks$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/messages\/guarded$/ },
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/requests\/[\w-]+$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/requests\/[\w-]+\/interrupt$/ },
  { methods: ["DELETE"], path: /^\/api\/bots\/[\w-]+\/queue\/[\w-]+$/ },
  { methods: ["POST"], path: /^\/api\/threads\/[\w-]+\/respond$/ }, // decline only: see the handler
  { methods: ["GET", "POST", "PUT", "PATCH", "DELETE"], path: /^\/api\/internal\// }, // capability bearer checked in the handler
  { methods: ["POST"], path: /^\/api\/testing\/internal-capability$/ }, // exists only with its private key
];

/** `GET /api/license` carrying a licence-state proof (license-source.ts licenseStateProof): passed on to the route, which
 * checks the proof. Without the header, or with anything but a digest in it, the request is a bot shell's like any other. */
export function connectorLicenseRead(method: string, path: string, proof: string | undefined): boolean {
  return method.toUpperCase() === "GET" && path === "/api/license" && typeof proof === "string" && /^[0-9a-f]{64}$/.test(proof.trim());
}

export function serviceAllowed(method: string, path: string): boolean {
  const upper = method.toUpperCase();
  return SERVICE_ALLOW.some((rule) => rule.methods.includes(upper) && rule.path.test(path));
}

/** Owner-trust loopback (the desktop app) or an admin-scoped session (a paired owner device, the owner's Cloud session);
 * never service-trust loopback (a shared server's bot shells) or a guest. */
export function ownerOrAdmin(auth: RequestAuth): boolean {
  return auth.kind === "loopback" ? auth.trust !== "service" : auth.scopes.includes("admin");
}

/** Packaged desktop: `owner`. Else OMB_LOOPBACK_TRUST=owner|service; unset, a hosted workspace (any OMB_ADMIN_*)
 * gets `service` and a headless server `owner`. Any other value fails closed. `localBrowsers`: see localBrowserTrust. */
export function resolveLoopbackTrust(input: {
  env?: NodeJS.ProcessEnv;
  desktopManaged: boolean;
  hostedWorkspace: boolean;
  /** A Cloud home's network traffic arrives through its edge proxy, so bare loopback is a bot's shell: always `service`. */
  cloudHome?: boolean;
  /** This server runs from TypeScript source rather than a build. */
  fromSource?: boolean;
}): { trust: LoopbackTrust; reason: string; warning?: string; localBrowsers: boolean } {
  const resolved = loopbackTrust(input);
  const browsers = localBrowserTrust(input.env ?? process.env, input.fromSource === true && !input.desktopManaged, resolved.trust);
  const warning = [resolved.warning, browsers.warning].filter(Boolean).join("; ");
  return { trust: resolved.trust, reason: resolved.reason, ...(warning ? { warning } : {}), localBrowsers: browsers.trusted };
}

function loopbackTrust(input: Parameters<typeof resolveLoopbackTrust>[0]): { trust: LoopbackTrust; reason: string; warning?: string } {
  const raw = (input.env ?? process.env).OMB_LOOPBACK_TRUST;
  const requested = raw?.trim().toLowerCase();
  if (input.cloudHome) {
    return { trust: "service", reason: "MausBot Cloud home", ...(raw !== undefined && requested !== "service" ? { warning: "OMB_LOOPBACK_TRUST is ignored on a MausBot Cloud home: a local request is always a service" } : {}) };
  }
  if (input.desktopManaged) {
    return { trust: "owner", reason: "desktop app", ...(raw !== undefined ? { warning: "OMB_LOOPBACK_TRUST is ignored in the desktop app" } : {}) };
  }
  if (requested === "owner" || requested === "service") {
    return {
      trust: requested,
      reason: "OMB_LOOPBACK_TRUST",
      ...(requested === "owner" && input.hostedWorkspace
        ? { warning: "OMB_LOOPBACK_TRUST=owner on a shared workspace: every bot's shell can change settings and approve cards as the owner" }
        : {}),
    };
  }
  if (raw !== undefined && requested !== "") {
    return { trust: "service", reason: "OMB_LOOPBACK_TRUST", warning: `OMB_LOOPBACK_TRUST="${raw.replace(/[^\w.-]/g, "").slice(0, 40)}" is not owner or service; using service` };
  }
  if (input.hostedWorkspace) return { trust: "service", reason: "hosted workspace" };
  return { trust: "owner", reason: "self-hosted default" };
}

export function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const value = host.trim().toLowerCase();
  if (!value) return false;

  let hostname = value;
  if (value.startsWith("[")) {
    const close = value.indexOf("]");
    if (close < 0 || (value.length > close + 1 && !/^:\d+$/.test(value.slice(close + 1)))) return false;
    hostname = value.slice(1, close);
  } else {
    const firstColon = value.indexOf(":");
    const lastColon = value.lastIndexOf(":");
    if (firstColon >= 0 && firstColon === lastColon) {
      if (!/^\d+$/.test(value.slice(firstColon + 1))) return false;
      hostname = value.slice(0, firstColon);
    }
  }

  if (hostname === "localhost" || hostname === "localhost.") return true;
  if (isIP(hostname) === 4) return hostname.startsWith("127.");
  return hostname === "::1" || hostname === "0:0:0:0:0:0:0:1";
}

/** Browsers send Sec-Fetch-Site and Sec-Fetch-Dest on every request to a loopback address and Origin on every WebSocket
 * handshake (Chrome 155 sends no Sec-Fetch-* there); a page can remove none of them. Node's fetch (undici) sends
 * Sec-Fetch-Mode alone, so it does not count; curl, the companion and the desktop app's main process send none. */
export function fromBrowser(req: IncomingMessage): boolean {
  const headers = req.headers;
  if (headers["sec-fetch-site"] !== undefined || headers["sec-fetch-dest"] !== undefined) return true;
  return headerValue(headers.upgrade)?.toLowerCase() === "websocket" && headers.origin !== undefined;
}

const LOCAL_BROWSER_TRUST = "OMB_DEV_TRUST_LOCAL_BROWSER";
/** Development only: a server run from a source checkout (`pnpm dev:server`, test fixtures) lets this machine's browsers in
 * as before, because Vite's dev proxy forwards them; a packaged, bundled, hosted or service-trust server ignores it. */
function localBrowserTrust(env: NodeJS.ProcessEnv, fromSource: boolean, trust: LoopbackTrust): { trusted: boolean; warning?: string } {
  if (env[LOCAL_BROWSER_TRUST] !== "1") return { trusted: false };
  if (!fromSource || trust !== "owner") {
    return { trusted: false, warning: `${LOCAL_BROWSER_TRUST} is ignored: it applies only to a development server run from source with owner trust` };
  }
  return { trusted: true, warning: `${LOCAL_BROWSER_TRUST}=1: browsers on this machine act as the owner (development only)` };
}

export const BROWSER_SIGN_IN = userError("serverError.auth.browserNotSignedIn").error;

export function isAllowedOrigin(origin: string | undefined | null): boolean {
  if (!origin) return true; // non-browser clients (CLIs, curl, tests) send none
  try {
    const o = new URL(origin);
    return isLoopbackHost(o.hostname) && (o.protocol === "http:" || o.protocol === "https:");
  } catch {
    return false;
  }
}

export function pairedSpeechHost(req: IncomingMessage, proof?: string) {
  const host = headerValue(req.headers["x-openmausbot-speech-host"]);
  if (req.headers.host === "companion-relay.invalid" && host && /^desktop:[0-9a-f]{32}$/.test(host) &&
      secureTokenMatch(headerValue(req.headers["x-openmausbot-companion-auth"]), proof ?? "")) return host;
}

export function requestOrigin(req: IncomingMessage): string | null {
  const host = headerValue(req.headers.host)?.trim();
  if (!host) return null;
  const forwarded = headerValue(req.headers["x-forwarded-proto"])?.split(",")[0]?.trim().toLowerCase();
  const proto = forwarded === "https" || forwarded === "http" ? forwarded : "http";
  return `${proto}://${host.toLowerCase()}`;
}

/** Every header a reverse proxy uses to name its client, so one that sets only X-Real-IP is still not loopback. */
export const PROXY_HEADERS = [
  "x-forwarded-for", "x-forwarded-proto", "x-forwarded-host", "forwarded",
  "x-real-ip", "cf-connecting-ip", "true-client-ip", "x-client-ip",
] as const;

/** Security: loopback trust rests on the Host header, which any client writes, so a request is remote (never the owner)
 * when it came through a proxy, over the IPC socket, or from another machine's address, as on a LAN listener. */
export function isProxied(req: IncomingMessage): boolean {
  if (ipcPeer(req) || networkPeer(req)) return true;
  return PROXY_HEADERS.some((name) => req.headers[name] !== undefined);
}

/** A paired phone's request. The companion marks everything it forwards and the mark only narrows, so this also
 * covers the standalone companion, which has no desktop token and so never sets `companionDevice`. */
export function fromPairedDevice(req: IncomingMessage, auth: RequestAuth): boolean {
  return (auth.kind === "loopback" && auth.companionDevice !== undefined) || req.headers?.["x-openmausbot-companion"] === "1";
}

const LOOPBACK_PEER = /^(?:127\.|::1$|::ffff:127\.)/;

/** A TCP peer other than this machine. */
export function networkPeer(req: IncomingMessage): boolean {
  const address = req.socket?.remoteAddress;
  return typeof address === "string" && !LOOPBACK_PEER.test(address);
}

/** An IPC listener's only peer is a forwarding gateway, so its requests are remote: never loopback trust. */
export function ipcPeer(req: IncomingMessage): boolean {
  const socket = req.socket;
  return Boolean(socket) && socket.remoteAddress === undefined && socket.remoteFamily === undefined;
}

let legacyOrigins: ReadonlySet<string> = new Set();

/** A Cloud home that moved to another provider (OMB_CLOUD_LEGACY_ORIGINS): its old address forwards here with Host
 * rewritten to this home's own name, so a page or client still on the old address sends that address as its Origin.
 * Security: only these exact origins count as this server's own besides its Host's; X-Forwarded-Host, which any client
 * writes, is never read. */
export function acceptLegacyOrigins(origins: readonly string[]): void {
  legacyOrigins = new Set(origins);
}

export function isSameOrigin(req: IncomingMessage): boolean {
  const origin = headerValue(req.headers.origin);
  if (!origin) return true;
  const own = requestOrigin(req), presented = origin.trim().toLowerCase();
  return own !== null && (presented === own || legacyOrigins.has(presented));
}

/** The desktop window's session adds the owner header to every request for this server, whichever page in it asks, and
 * a saved server can be opened in that window at another loopback origin. So a browser's header counts only on a
 * same-origin request or the window's own navigation; any other page there is a different site. */
export function fromOwnPage(req: IncomingMessage): boolean {
  if (!fromBrowser(req)) return true;
  const site = headerValue(req.headers["sec-fetch-site"])?.trim().toLowerCase();
  return isSameOrigin(req) && (site === undefined || site === "same-origin" || site === "none");
}

/** Unlike isSameOrigin, a request with neither Origin nor Sec-Fetch-Site fails. */
export function provesSameOrigin(req: IncomingMessage): boolean {
  if (headerValue(req.headers.origin)) return isSameOrigin(req);
  return headerValue(req.headers["sec-fetch-site"])?.trim().toLowerCase() === "same-origin";
}

/** Remote clients arrive through a local proxy whose X-Forwarded-For names the source (Caddy overwrites the client's). */
export function requestSource(req: IncomingMessage): string {
  const peer = req.socket?.remoteAddress || "unknown";
  const viaLocalProxy = ipcPeer(req) || peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1";
  // Only the LAST hop was written by the trusted same-machine proxy.
  const hops = viaLocalProxy ? (headerValue(req.headers["x-forwarded-for"]) ?? "").split(",").map((h) => h.trim()).filter(Boolean) : [];
  const forwarded = hops.length ? hops[hops.length - 1] : undefined;
  return sanitizeSource(forwarded || peer);
}

/** Bounded and address-shaped, so a hostile header cannot put control characters in logs or grow the lockout map. */
export function sanitizeSource(value: string): string {
  const clean = value.replace(/[^\w.:%[\]-]/g, "");
  return (clean || "unknown").slice(0, 64);
}

export function labelFromUserAgent(userAgent: string | undefined): string {
  const ua = userAgent ?? "";
  if (!ua) return "Unnamed device";
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : /curl\//.test(ua) ? "curl" : "Client";
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}

export function userAgentHeader(header: IncomingHttpHeaders["user-agent"]): string | undefined {
  return typeof header === "string" ? header : header?.[0];
}

/** Fields every pairing exchange reads from the HTTP request, plus the OS a companion app names in its body (only a known
 * one is kept; it only picks the device's icon and group in the device list). */
export function pairingWireFromRequest(req: IncomingMessage, platform?: unknown): { source: string; userAgent: string | undefined; fallbackLabel: string; platform?: SessionClientPlatform } {
  const userAgent = userAgentHeader(req.headers["user-agent"]);
  const known = normalizeClientPlatform(platform);
  return { source: requestSource(req), userAgent, fallbackLabel: labelFromUserAgent(userAgent), ...(known ? { platform: known } : {}) };
}

export function bearerToken(header: string | string[] | undefined): string | undefined {
  const value = headerValue(header);
  if (!value) return undefined;
  const m = /^Bearer\s+(\S+)$/i.exec(value.trim());
  return m?.[1];
}

/** Cookies are scoped by host, not port; the environment id stops a reinstalled server reading its predecessor's cookie. */
export function sessionCookieName(port: number, environmentId: string): string {
  return `omb_session_${port}_${environmentId.replace(/[^a-z0-9]/gi, "").slice(0, 12)}`;
}

export function serializeSessionCookie(
  name: string,
  token: string,
  options: { secure: boolean; maxAgeSeconds: number },
): string {
  const parts = [`${name}=${token}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${options.maxAgeSeconds}`];
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

export function clearSessionCookie(name: string): string {
  return `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

/** One Skill Burger's name segment, as `shared/skill-md.ts` defines it. */
const SKILL_BURGER_NAME = "[a-z0-9]+(?:-[a-z0-9]+)*";
const SKILL_BURGER_NAME_PATH = new RegExp(`^/api/skill-burgers/${SKILL_BURGER_NAME}$`);
const SKILL_BURGER_PATHS_PATH = new RegExp(`^/api/skill-burgers/${SKILL_BURGER_NAME}/paths$`);

/** What a `client` session may do. Default deny: a new route is admin-only until listed here. */
export const CLIENT_ALLOW: ReadonlyArray<{
  methods: readonly string[];
  path: RegExp;
  feature?: "sharedComputers" | "perBotLocalVm";
  memberOnly?: boolean;
}> = [
  { methods: ["GET"], path: /^\/api\/auth\/session$/ },
  { methods: ["GET"], path: /^\/api\/notifications$/ },
  { methods: ["POST"], path: /^\/api\/notifications\/read-all$/ },
  { methods: ["POST"], path: /^\/api\/notifications\/clear$/ },
  { methods: ["POST"], path: /^\/api\/notifications\/[\w-]+\/read$/ },
  // the update check only reads a version
  { methods: ["GET"], path: /^\/api\/updates\/check$/ },
  { methods: ["POST"], path: /^\/api\/auth\/stream-ticket$/ },
  { methods: ["POST"], path: /^\/api\/auth\/logout$/ },
  // A Team Cloud member's own themes: the route answers each person with theirs alone, and a limited session elsewhere with none.
  { methods: ["GET", "PUT", "PATCH", "POST", "DELETE"], path: /^\/api\/themes(?:\/[a-z0-9-]+(?:\/(?:duplicate|export))?)?$/ },
  { methods: ["GET", "HEAD"], path: /^\/api\/theme-assets\/[a-z0-9-]+\/[\w.-]+$/ },
  // A Team Cloud member's own Claude subscription sign-in, in their own engine home; anywhere else it is not found.
  { methods: ["POST"], path: /^\/api\/instances\/[\w.-]+\/own-auth\/(?:start|complete|cancel|sign-out)$/ },
  { methods: ["GET"], path: /^\/api\/instances\/[\w.-]+\/own-auth\/status$/ },
  // A self-hosted member's own code for MausBot: it carries their address and scopes, never more.
  { methods: ["POST"], path: /^\/api\/auth\/member-code$/ },
  // A Team Cloud member's own phone: the code carries their address and role, never more (routes/team-phone.ts).
  { methods: ["POST"], path: /^\/api\/team\/phone-pairing$/ },
  // The phones those codes opened: a member lists and removes their own only (routes/team-phone.ts visiblePhones).
  { methods: ["GET"], path: /^\/api\/team\/phones$/ },
  { methods: ["DELETE"], path: /^\/api\/team\/phones\/[\w-]+$/ },
  // Own desktop connector, bound to a private secret; listed only while features.sharedComputers is on.
  { methods: ["POST"], path: /^\/api\/shared-computers\/(?:connect|[\w-]+\/(?:poll|lease|result|disconnect))$/, feature: "sharedComputers" },
  { methods: ["GET"], path: /^\/api\/shared-computers$/, feature: "sharedComputers" },
  // The same desktop's device link: a WebSocket bound to that secret too.
  { methods: ["GET"], path: /^\/api\/shared-computers\/[\w-]+\/link$/, feature: "sharedComputers" },
  // MausBot's browser link in this person's own Chrome: the ticket is bound to the session's installation.
  { methods: ["POST"], path: /^\/api\/browser\/extension-link\/ticket$/, feature: "sharedComputers" },
  { methods: ["GET"], path: /^\/api\/browser\/extension-link$/, feature: "sharedComputers" },
  // This phone's own apps, keyed by its session (routes/phones.ts): register, poll, lease, answer.
  { methods: ["GET", "PUT", "DELETE"], path: /^\/api\/phones\/self$/ },
  { methods: ["GET"], path: /^\/api\/phones\/self\/jobs$/ },
  { methods: ["POST"], path: /^\/api\/phones\/self\/jobs\/[\w-]+\/(?:lease|result)$/ },
  // This phone's own push registrations, alerts and Live Activities, keyed by its session (routes/phone-push.ts).
  { methods: ["GET", "PUT", "DELETE"], path: /^\/api\/push\/(?:device|activity)$/ },
  { methods: ["GET"], path: /^\/api\/health$/ },
  { methods: ["GET"], path: /^\/api\/edition$/ },
  { methods: ["GET"], path: /^\/api\/brand$/ },
  { methods: ["GET"], path: /^\/api\/events$/ },
  // reads that carry no secrets
  { methods: ["GET"], path: /^\/api\/bots$/ },
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+$/ },
  { methods: ["GET"], path: /^\/api\/team-map$/ },
  // Members need instance capabilities (queueing) to steer running turns; the route itself requires only a valid session.
  { methods: ["GET"], path: /^\/api\/instances$/ },
  // a link into the organisation's Admin: identifiers only, and Admin authorizes its own visitor
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/slack-management$/ },
  // what a bot made in the conversations this viewer can read, the same rows those conversations' messages show (routes/bot-library.ts)
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/library$/ },
  { methods: ["GET"], path: /^\/api\/search$/ },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/goals$/ },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/messages$/ },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/image$/ },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/tool$/ },
  // an app row's document is transcript data, read under the transcript's rules
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/app(?:\/download)?$/ },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/export$/ },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/evidence(?:\.tar|\/[A-Za-z0-9-]{8,64}\/step-\d{6,12}\.jpg)?$/ },
  { methods: ["GET", "POST"], path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/file$/ },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/job$/ },
  { methods: ["POST"], path: /^\/api\/threads\/[\w-]+\/job\/[\w-]+\/stop$/ },
  { methods: ["POST"], path: /^\/api\/speech\/devices\/(?:status|begin|finish|challenge|confirm)$/, memberOnly: true },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/(?:messages|speech|point-destination)$/ },
  // Only says whether a line is a stop, so the Team map knows where an @everyone line goes (routes/stop-line.ts).
  { methods: ["POST"], path: /^\/api\/stop-line$/ },
  // Suggested next lines for a conversation the caller reads and may write in, and whether they are on (routes/suggested-reply.ts).
  { methods: ["GET", "POST"], path: /^\/api\/suggested-reply$/ },
  // A /btw side question on a conversation the caller reads and may write in, and its dismissal (routes/side-question.ts).
  { methods: ["POST"], path: /^\/api\/side-question$/ },
  { methods: ["DELETE"], path: /^\/api\/side-question\/[\w-]+$/ },
  // Save or send a draft card in a conversation the caller reads and may write in (email-draft-card.ts).
  { methods: ["POST"], path: /^\/api\/email-draft$/ },
  // Save the person's version of a bot's draft block (draft-block.ts).
  { methods: ["POST"], path: /^\/api\/draft-block$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/messages\/[\w-]+\/edit$/ },
  { methods: ["POST", "DELETE"], path: /^\/api\/bots\/[\w-]+\/setup-request$/ }, // Set me up: what a typed /setup could do
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/active-branch$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/compact$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/start-fresh$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/skill-review$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/context$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/helper-followup$/ }, // MausBot's own person only: see mayFollowUp
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/interrupt$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/read$/ },
  { methods: ["DELETE"], path: /^\/api\/bots\/[\w-]+\/queue\/[\w-]+$/ },
  { methods: ["PATCH"], path: /^\/api\/bots\/[\w-]+\/queue\/reorder$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/queue\/[\w-]+\/steer$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/tasks$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+\/forks$/ },
  { methods: ["POST", "PATCH", "DELETE"], path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+\/title$/ },
  { methods: ["PATCH"], path: /^\/api\/bots\/[\w-]+\/profile$/ },
  { methods: ["PATCH"], path: /^\/api\/bots\/[\w-]+$/ }, // display fields only: see clientBotPatchViolation
  // A Team Cloud member makes a bot of their own and deletes it while nobody else can use it: the handlers refuse every
  // other session without the admin scope, and a member's bot takes only what memberBotCreateViolation allows.
  { methods: ["POST"], path: /^\/api\/bots$/ },
  { methods: ["DELETE"], path: /^\/api\/bots\/[\w-]+$/ },
  { methods: ["PUT"], path: /^\/api\/bots\/order$/ }, // the fleet's display order; the handler accepts only bots the caller sees
  { methods: ["POST"], path: /^\/api\/(?:bots|threads)\/[\w-]+\/respond$/ },
  { methods: ["POST"], path: /^\/api\/threads\/[\w-]+\/undo$/ }, // whoever may answer the card: see the handler
  { methods: ["GET"], path: /^\/api\/bursts\/[\w-]+$/ }, // whoever sees the chat: see the handler
  { methods: ["POST"], path: /^\/api\/bursts\/[\w-]+\/(?:run|cancel|retry|edit)$/ }, // whoever may answer the card: see the handler
  { methods: ["PATCH"], path: /^\/api\/bots\/[\w-]+\/cards\/[\w-]+$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/secret-cards\/[\w-]+\/(?:resume|dismiss)$/ },
  // A secret only the conversation's own person may type in: kept behind the card, never in Settings (routes/secret-cards.ts).
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/secret-cards\/[\w-]+\/save$/ },
  // Save a login: the password goes to the encrypted store, and no client route reads one back.
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/sign-in-cards\/[\w-]+\/(?:done|cancel|save-login)$/ },
  // Where a login saved from the card would fill: the host of the bot's open page, which its live view shows anyway.
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/sign-in-cards\/[\w-]+\/save-login$/ },
  // A member reaches only the bots shown to them.
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/browser\/live$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/browser\/action$/ },
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/browser\/(?:stream|download\/[\w-]+)$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/browser\/upload$/ },
  // A bot's Data, read-only as a phone shows it: the sheet and tables, a page of a table or card (a catalog lookup, never
  // SQL), a chart card's picture. Running, changing and exporting stay an admin's (data/routes.ts).
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/data$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/data\/page$/ },
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/data\/cards\/c_\d+\/image$/ },
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/connector-cards\/[\w-]+\/status$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/connector-cards\/[\w-]+\/(?:resume|dismiss)$/ },
  // A member signs in to their own MCP server from its card; the handler keeps an app's card and a shared server's an admin's.
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/connector-cards\/[\w-]+\/authorize$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/always-allow$/ }, // must match a pending card
  // an app reaches only its own MCP server, under the bot's rules; its context is bounded text
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/apps\/[\w-]+\/(?:rpc|context)$/ },
  { methods: ["POST"], path: /^\/api\/groups$/ },
  { methods: ["POST"], path: /^\/api\/groups\/(?:default|cross-department)$/ },
  { methods: ["POST"], path: /^\/api\/groups\/[\w-]+\/messages$/ },
  { methods: ["GET", "POST"], path: /^\/api\/groups\/[\w-]+\/speech$/ },
  { methods: ["GET"], path: /^\/api\/groups\/[\w-]+\/tasks\/[\w-]+\/owners$/ }, // names only, of people who see the thread
  { methods: ["POST"], path: /^\/api\/groups\/[\w-]+\/interrupt$/ },
  { methods: ["POST"], path: /^\/api\/groups\/[\w-]+\/members\/[\w-]+\/compact$/ },
  { methods: ["POST"], path: /^\/api\/groups\/[\w-]+\/read$/ },
  { methods: ["DELETE"], path: /^\/api\/groups\/[\w-]+\/queue\/[\w-]+$/ },
  { methods: ["POST"], path: /^\/api\/groups\/[\w-]+\/queue\/[\w-]+\/steer$/ },
  { methods: ["POST"], path: /^\/api\/groups\/[\w-]+\/tasks$/ },
  { methods: ["GET"], path: /^\/api\/groups\/[\w-]+\/(?:threads\/summary|browser-previews(?:\/[\w-]+\/[\w-]+)?)$/ },
  { methods: ["POST"], path: /^\/api\/groups\/[\w-]+\/tasks\/[\w-]+\/forks$/ },
  { methods: ["POST", "PATCH", "DELETE"], path: /^\/api\/groups\/[\w-]+\/tasks\/[\w-]+$/ },
  { methods: ["PATCH"], path: /^\/api\/groups\/[\w-]+$/ }, // display fields only: see clientGroupPatchViolation
  { methods: ["POST"], path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/reactions$/ },
  { methods: ["POST"], path: /^\/api\/attachments$/ },
  { methods: ["GET"], path: /^\/api\/attachments\/[\w.-]+$/ },
  { methods: ["DELETE"], path: /^\/api\/attachments\/[\w.-]+$/ }, // only the uploader's, only while nothing uses it
  { methods: ["POST"], path: /^\/api\/files$/ },
  // voice: labels and audio, never the key
  { methods: ["GET"], path: /^\/api\/tts\/voices$/ },
  { methods: ["POST"], path: /^\/api\/tts\/prepare$/ },
  { methods: ["POST"], path: /^\/api\/tts\/speak$/ },
  { methods: ["GET", "POST"], path: /^\/api\/automation-folders$/ },
  // routines: the input carries no cwd or permission field
  { methods: ["GET", "POST"], path: /^\/api\/routines$/ },
  { methods: ["PATCH", "DELETE"], path: /^\/api\/routines\/[\w-]+$/ },
  { methods: ["POST"], path: /^\/api\/routines\/[\w-]+\/run$/ },
  { methods: ["POST"], path: /^\/api\/routine-runs\/[\w-]+\/(?:cancel|seen)$/ },
  { methods: ["POST"], path: /^\/api\/routine-runs\/seen-all$/ },
  // Pinned home-screen widgets of the chats this viewer reads; only someone who may edit the bot removes one (routes/home-widgets.ts).
  { methods: ["GET"], path: /^\/api\/home-widgets$/ },
  { methods: ["DELETE"], path: /^\/api\/home-widgets\/hw[A-Za-z0-9]{6,32}$/ },
  // webhook list is secret-free; creating or rotating one is not
  { methods: ["GET"], path: /^\/api\/webhooks$/ },
  // app-event automations: the list carries no credential; creating or changing one is the owner's
  { methods: ["GET"], path: /^\/api\/app-triggers$/ },
  // counts and lines from the threads this viewer can see; engine and app fixes only for an admin
  { methods: ["GET"], path: /^\/api\/today$/ },
  // configured-or-not booleans; the handler strips the few identifying fields for clients
  { methods: ["GET"], path: /^\/api\/config$/ },
  // a person's own "About you" on a Team Cloud
  { methods: ["GET", "PUT"], path: /^\/api\/me$/ },
  // whether the person saw their own welcome to the team, and its steps they finished (team-welcome.ts)
  { methods: ["PUT"], path: /^\/api\/me\/welcome$/ },
  // their own "Email me when I'm away" switch on a Team Cloud
  { methods: ["GET", "PUT"], path: /^\/api\/me\/away-emails$/ },
  // what a bot remembers about the signed-in person on a Team Cloud: their own layer only (routes/bot-memory.ts ownLayer)
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/memory\/mine$/ },
  { methods: ["GET", "PUT", "DELETE"], path: /^\/api\/bots\/[\w-]+\/memory\/mine\/file$/ },
  // a Team Cloud member sharing their own private conversation, and saving a line to a bot's team memory: the handler
  // lets only the conversation's person share it and only its author or an admin remove a line (routes/conversation-share.ts)
  { methods: ["GET", "POST"], path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+\/share$/ },
  { methods: ["GET", "POST"], path: /^\/api\/bots\/[\w-]+\/memory\/team$/ },
  { methods: ["DELETE"], path: /^\/api\/bots\/[\w-]+\/memory\/team\/[\w-]+$/ },
  // a Team Cloud's member moving a bot of their own in: it answers with a sign-in for that one bot
  { methods: ["POST"], path: /^\/api\/team-move-in$/ },
  // a Team Cloud member's own connections: only the session's own person, never a value back
  { methods: ["GET", "POST", "DELETE"], path: /^\/api\/telegram$/ },
  { methods: ["GET"], path: /^\/api\/team\/my-connections$/ },
  { methods: ["POST"], path: /^\/api\/team\/my-connections\/(?:apps\/[\w-]{1,64}\/connect|mcp\/[a-z][a-z0-9_-]{0,31}\/sign-in)$/ },
  { methods: ["PUT"], path: /^\/api\/team\/my-connections\/mcp\/[a-z][a-z0-9_-]{0,31}\/key$/ },
  { methods: ["DELETE"], path: /^\/api\/team\/my-connections\/(?:apps\/[\w-]{1,64}|mcp\/[a-z][a-z0-9_-]{0,31})$/ },
  // a Team Cloud member's own saved secrets, by name only: the handler lists and deletes the session's own alone (routes/vault.ts)
  { methods: ["GET"], path: /^\/api\/vault$/ },
  { methods: ["DELETE"], path: /^\/api\/vault\/secrets\/[\w-]{1,128}$/ },
  // the person opened the app: their own brief on a Team Cloud, nothing recorded for anyone else
  { methods: ["POST"], path: /^\/api\/presence\/active$/ },
  // which shared conversation a team member's window shows: the handler keeps only one they and others may read
  { methods: ["POST"], path: /^\/api\/presence\/here$/ },
  // what a bot asks of this person: their own questions and approvals only
  { methods: ["GET"], path: /^\/api\/needs-you$/ },
  // a person's own inbox: its lines, how many wait, and one of them read, unread again or done; the handler serves the session's own alone
  { methods: ["GET"], path: /^\/api\/inbox(?:\/count)?$/ },
  { methods: ["POST"], path: /^\/api\/inbox\/read-all$/ },
  { methods: ["POST"], path: /^\/api\/inbox\/[\w-]+\/(?:read|unread|done)$/ },
  // who a Team Cloud bot can report to, and handing over a bot the member owns: the handler checks who may
  { methods: ["GET", "POST"], path: /^\/api\/team\/direct$/ },
  { methods: ["GET"], path: /^\/api\/team\/people$/ },
  { methods: ["GET"], path: /^\/api\/sidebar-sections\/meta$/ },
  // a department's people, its bots (those the Lead can edit) and its brief: the handlers take the owner, an admin, or a Lead of that very department
  // (department-access.ts mayManageDepartment) and answer anyone else as they answer a missing department
  { methods: ["PUT"], path: /^\/api\/sidebar-sections\/(?:members|bots|defaults)$/ },
  { methods: ["GET", "PUT"], path: /^\/api\/section-context$/ },
  // the workspace's banner picture: everyone signed in here sees it; changing it (PUT, DELETE) is an admin's
  { methods: ["GET"], path: /^\/api\/workspace\/banner$/ },
  // the project's announcement cards, the same public file for everyone (routes/announcements.ts)
  { methods: ["GET"], path: /^\/api\/announcements$/ },
  // a teammate's picture: the handler serves it to the team's own members only
  { methods: ["GET"], path: /^\/api\/team\/people\/p_[\w-]{22}\/picture$/ },
  { methods: ["PUT"], path: /^\/api\/bots\/[\w-]+\/reports-to$/ },
  // a Team Cloud bot's sharing: the handler lets only someone who can edit the bot change it
  { methods: ["PUT"], path: /^\/api\/bots\/[\w-]+\/access$/ },
  // Bulk copy and Undo of connected-app access: the handler requires edit on the source and every target bot.
  { methods: ["POST"], path: /^\/api\/bots\/access\/bulk-(?:apply|undo)$/ },
  // a bot's API: anyone who sees the bot reads whether it is on; the handler lets only someone who can edit the bot change it
  { methods: ["GET", "POST"], path: /^\/api\/bots\/[\w-]+\/bot-api$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/bot-api\/new-key$/ },
  // asking to chat with a team bot one can view: the handler puts a card in the inbox of whoever can let them in
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/access-request$/ },
  // what the viewer's own bots put online, from conversations they can read; the handler deletes only what is theirs
  { methods: ["GET"], path: /^\/api\/published-apps(?:\/framing)?$/ },
  { methods: ["POST"], path: /^\/api\/published-apps\/delete$/ },
  // the apps a person saved from bots' pages: the handler shows and changes only their own, from conversations they read;
  // everyone sees the sample apps, which only an admin removes or renames
  { methods: ["GET", "POST"], path: /^\/api\/local-apps$/ },
  { methods: ["GET", "PATCH", "DELETE"], path: /^\/api\/local-apps\/la_[A-Za-z0-9_-]{16}$/ },
  { methods: ["GET"], path: /^\/api\/local-apps\/la_[A-Za-z0-9_-]{16}\/app$/ },
  // a Team Cloud's shared folder: every member reads and adds; the handler lets a member delete or rename only what they
  // uploaded (routes/team-files.ts); off a Team Cloud they answer 404
  { methods: ["GET"], path: /^\/api\/team-files(?:\/file)?$/ },
  { methods: ["PUT"], path: /^\/api\/team-files\/file$/ },
  { methods: ["POST"], path: /^\/api\/team-files\/(?:folder|rename|delete)$/ },
  // a Team Cloud's board: the handler shows and changes an item only for someone who sees its room thread and may write in
  // the room (routes/board.ts); off a Team Cloud, or with the board off, they answer 404
  { methods: ["GET"], path: /^\/api\/board(?:\/people)?$/ },
  { methods: ["POST"], path: /^\/api\/board\/items$/ },
  { methods: ["PATCH", "DELETE"], path: /^\/api\/board\/items\/[\w-]+$/ },
  // Slack for Clouds: the Admin calls these with the member's own session, and the handler answers each as that member
  // alone, on a personal Cloud its owner alone (routes/team-slack.ts); off a Cloud they answer 404
  { methods: ["GET"], path: /^\/api\/slack\/team\/(?:bots|capabilities)$/ },
  // Skill Burgers: the routes check who may change which (a bot's own: its editors; every chat: an admin).
  { methods: ["GET", "POST"], path: /^\/api\/skill-burgers$/ },
  // A name is lowercase letters, digits and single hyphens (shared/skill-md.ts). This path is still percent-encoded while
  // the handler decodes it, so a rule spelled [^/]+ would let %2F stand for the separator that opens /paths, /fix and
  // /runs to a client session.
  { methods: ["GET", "PATCH", "DELETE"], path: SKILL_BURGER_NAME_PATH },
  { methods: ["POST"], path: SKILL_BURGER_PATHS_PATH },
  { methods: ["POST"], path: /^\/api\/skill-burger-summary$/ },
  { methods: ["POST"], path: /^\/api\/slack\/team\/messages(?:\/[0-9a-f-]{36}\/stop)?$/ },
  // GitHub sign-in: a Team Cloud member's own only; anywhere else the handler takes the owner or an admin alone and never
  // answers with a token (routes/github-sign-in.ts)
  { methods: ["GET"], path: /^\/api\/github\/sign-in$/ },
  { methods: ["POST"], path: /^\/api\/github\/sign-in\/(?:start|cancel|token|sign-out)$/ },
  // Signed-in members on a self-hosted server in per-bot Local VM mode may view, wake, and take over their accessible
  // bot's isolated container desktop; shared/pool/VPS/cloud computers and anonymous chat-only pairings stay admin-only.
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/local-computer$/, feature: "perBotLocalVm", memberOnly: true },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/local-computer\/(?:start|screenshot|join)$/, feature: "perBotLocalVm", memberOnly: true },
  { methods: ["GET", "POST"], path: /^\/api\/bots\/[\w-]+\/computer\/control$/, feature: "perBotLocalVm", memberOnly: true },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/computer\/viewer-close$/, feature: "perBotLocalVm", memberOnly: true },
  { methods: ["GET"], path: /^\/api\/desktop-viewer\/local\/bot-[a-f0-9]{64}(?:\/websockify)?$/, feature: "perBotLocalVm", memberOnly: true },
];

export function requiredScope(
  method: string,
  path: string,
  features: { sharedComputers?: boolean; perBotLocalVm?: boolean } = {},
  member = false,
): Scope {
  const upper = method.toUpperCase();
  for (const rule of CLIENT_ALLOW) {
    if (rule.feature && features[rule.feature] !== true) continue;
    if (rule.memberOnly && !member) continue;
    if (rule.path.test(path) && rule.methods.includes(upper)) return "client";
  }
  return "admin";
}

// Security: a session of MausBot, the Chrome extension (one bound to a copy's installation), is never admin anywhere,
// whatever role it records. It reaches what a paired chat device reaches and its own routes below, never a route that makes
// a code, a key, a sign-in or a lent computer, so nothing it opens outlives "remove MausBot". Handlers see `["client"]`
// everywhere; the role its session records only says whose it is (a personal Cloud's owner's lines, cards and Chrome).
/** MausBot's own routes beyond a chat device's: renewing its places through the desktop app, and its browser link in the
 * person's Chrome (whose handlers decide who may link). */
export const MAUSBOT_ROUTES: ReadonlyArray<{ methods: readonly string[]; path: RegExp }> = [
  { methods: ["POST"], path: /^\/api\/auth\/extension-login\/renew$/ },
  { methods: ["POST"], path: /^\/api\/browser\/extension-link\/ticket$/ },
  { methods: ["GET"], path: /^\/api\/browser\/extension-link$/ },
];
/** A chat device's routes MausBot never reaches: each makes a code, a sign-in or a link of its own (its member code is only
 * ever for its own copy: routes/member-code.ts). */
export const MAUSBOT_NEVER: readonly RegExp[] = [
  /^\/api\/speech\/devices(?:\/|$)/,
  /^\/api\/team\/phone-pairing$/, /^\/api\/shared-computers(?:\/|$)/, /^\/api\/phones\/self(?:\/|$)/,
  // A bot's API key, and a sign-in that moves a bot in: credentials of their own that would outlive removing MausBot.
  /^\/api\/bots\/[\w-]+\/bot-api(?:\/|$)/, /^\/api\/team-move-in(?:\/|$)/,
];

export function mausbotMayReach(method: string, path: string, features: { sharedComputers?: boolean; perBotLocalVm?: boolean } = {}, member = false): boolean {
  if (MAUSBOT_ROUTES.some((rule) => rule.methods.includes(method.toUpperCase()) && rule.path.test(path))) return true;
  return !MAUSBOT_NEVER.some((never) => never.test(path)) && requiredScope(method, path, features, member) === "client";
}

/** A client may change how a bot looks, never what it may do. */
const CLIENT_BOT_PATCH_FIELDS = new Set([
  "unread", "pinned", "pinnedMessageId", "color", "mascotExpression", "mascotBody", "mascotFaceColor", "mascotBodyColor", "mascotMaterial",
  "avatarUrl", "avatarCrop", "avatarZoom", "avatarFocusX", "avatarFocusY", "sidebarHidden", "welcomed",
]);
/** How a bot looks to everyone who sees it. */
const SHARED_LOOK_FIELDS = new Set([
  "color", "mascotExpression", "mascotBody", "mascotFaceColor", "mascotBodyColor", "mascotMaterial", "avatarUrl", "avatarCrop", "avatarZoom", "avatarFocusX", "avatarFocusY",
]);
/** `ownMausBot`: the session's own MausBot on a Team Cloud, which its member may also rename. `teamMember`: a Team Cloud
 * member's session, which changes no other bot's look. */
export function clientBotPatchViolation(body: unknown, ownMausBot = false, teamMember = false): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "body";
  for (const key of Object.keys(body)) {
    if (ownMausBot && key === "name") continue;
    if (!CLIENT_BOT_PATCH_FIELDS.has(key) || (teamMember && !ownMausBot && SHARED_LOOK_FIELDS.has(key))) return key;
  }
  return null;
}

const PAIRED_DEVICE_BOT_PATCH_FIELDS: ReadonlySet<string> = new Set([
  ...CLIENT_BOT_PATCH_FIELDS, "hidden", "approvalMode", "acknowledgeLocalAuto", "fallback", "mcpServers",
  "cwd", "browser", "recordBrowserSteps", "xResearch", "composio", "connectorScopes", "computer", "cloudBackend",
  "visibility", "checkWork", "memoryModel", "cacheKeepWarm", "maxThreads",
]);
export function pairedDeviceBotPatchViolation(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "body";
  // Security: This computer hands a bot the desktop's own screen and keyboard, so it is chosen at the desktop only.
  const { computer, cloudBackend } = body as Record<string, unknown>;
  if (computer !== undefined && !["cloud", "vm", "browser", "off"].some(choice => choice === computer)) return "computer";
  if (cloudBackend !== undefined && cloudBackend !== "box" && cloudBackend !== "vps") return "cloudBackend";
  return Object.keys(body).find((key) => !PAIRED_DEVICE_BOT_PATCH_FIELDS.has(key)) ?? null;
}

/** All a paired device or a Team Cloud move-in may give a bot it makes or brings in: who the bot is, how it looks, its
 * own playbooks, projects and library skills, and which of this place's models it runs on. Everything else (what it may
 * do and reach, where it runs, its department, whom it answers to or directs, whether it is the MausBot or a package's
 * bot) only an admin on the host sets. */
const BOT_PROFILE_SETTINGS: ReadonlySet<string> = new Set([
  ...CLIENT_BOT_PATCH_FIELDS, ...BOT_PROFILE_PATCH_FIELDS, "hidden",
  "modelSelection", "requireAvailableModel", "fallback", "projects", "playbooks", "assignedSkills",
]);

/** The first field of `fields` beyond a bot's profile; null when there is none. */
export function adminOnlyBotSetting(fields: Record<string, unknown>): string | null {
  return Object.keys(fields).find((key) => !BOT_PROFILE_SETTINGS.has(key)) ?? null;
}

export function botProfileSettings(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([key]) => BOT_PROFILE_SETTINGS.has(key)));
}

/** What a Team Cloud member who can edit a bot may change: its profile and model (as a bot they bring in), which of the
 * team's connected apps and MCP servers it uses, and which built-in tool groups it is shown. Never what it may do on its
 * computer, where it runs, its department or whom it answers to or directs: those stay an admin's. */
const EDITOR_BOT_PATCH_FIELDS: ReadonlySet<string> = new Set([
  ...BOT_PROFILE_SETTINGS, "threadId", "composio", "connectorTools", "connectorScopes", "mcpServers", "toolsOff",
]);
/** A member who can only view a bot marks it read, nothing else. */
const VIEWER_BOT_PATCH_FIELDS: ReadonlySet<string> = new Set(["unread"]);

export function memberBotPatchViolation(body: unknown, level: "view" | "chat" | "edit", ownMausBot = false, teamMember = false): string | null {
  if (level === "chat") return clientBotPatchViolation(body, ownMausBot, teamMember);
  if (!body || typeof body !== "object" || Array.isArray(body)) return "body";
  const allowed = level === "edit" ? EDITOR_BOT_PATCH_FIELDS : VIEWER_BOT_PATCH_FIELDS;
  return Object.keys(body).find((key) => !allowed.has(key)) ?? null;
}

/** What a Team Cloud member may say of a bot they make: what someone who can edit a bot may change, and nothing else.
 * Its sharing, its department, whom it answers to, what it may do and where it runs are not theirs to set at creation:
 * the bot starts private to them with the server's own defaults. The first field beyond that; null when there is none. */
export function memberBotCreateViolation(body: Record<string, unknown>): string | null {
  const { settings, useDefaults: _useDefaults, ...asked } = body;
  const nested = settings && typeof settings === "object" && !Array.isArray(settings) ? Object.keys(settings) : settings === undefined ? [] : ["settings"];
  return [...Object.keys(asked), ...nested].find((key) => key === "threadId" || !EDITOR_BOT_PATCH_FIELDS.has(key)) ?? null;
}

/** Same for a room: name and reading state, never its folder or who answers. */
const CLIENT_GROUP_PATCH_FIELDS: ReadonlySet<string> = new Set(["name", "bulletin", "unread", "pinnedMessageId", "section", "turnTimeoutMinutes"]);
const PAIRED_DEVICE_GROUP_PATCH_FIELDS: ReadonlySet<string> = new Set([...CLIENT_GROUP_PATCH_FIELDS, "memberIds", "defaultResponder", "turnsPerMember", "cwd"]);
const groupPatchViolation = (body: unknown, fields: ReadonlySet<string>): string | null =>
  !body || typeof body !== "object" || Array.isArray(body) ? "body" : Object.keys(body).find((key) => !fields.has(key)) ?? null;
export const clientGroupPatchViolation = (body: unknown) => groupPatchViolation(body, CLIENT_GROUP_PATCH_FIELDS);
export const pairedDeviceGroupPatchViolation = (body: unknown) => groupPatchViolation(body, PAIRED_DEVICE_GROUP_PATCH_FIELDS);

export interface ResolveOptions {
  sessions: SessionRegistry;
  cookieName: string;
  streamPath: string;
  /** The path whose `ticket` query is a browser link ticket; absent redeems none. */
  linkPath?: string;
  url: URL;
  /** Desktop capability over Electron's private child port: with it, every public loopback mutation must come through the desktop's web session. */
  loopbackMutationToken?: string;
  companionMutationToken?: string;
  features?: { sharedComputers?: boolean; perBotLocalVm?: boolean };
  /** Absent is `owner`; ignored while loopbackMutationToken is in force. */
  loopbackTrust?: LoopbackTrust;
  /** Under `service`: a per-launch secret from `openmausbot serve` over stdin (never env, which other children read); it opens only pairing codes. */
  cliOwnerToken?: string;
  /** Under `service`: the cloud Slack worker's relay token. When set, that worker's five mutation routes
   * (see SLACK_RELAY_ROUTES) require it in the `x-openmausbot-relay-token` header; unset keeps today's behaviour. */
  slackRelayToken?: string;
  /** resolveLoopbackTrust's `localBrowsers`: a development server lets this machine's browsers use loopback trust. */
  trustLocalBrowser?: boolean;
  /** Why a session made for one task may not make this request (a Team Cloud's sign-in that moves one bot in), else null. */
  restricted?(session: SessionRecord, method: string, path: string, url: URL): string | null;
  /** The sentence a person reads when their session lacks the scope for this request; null keeps the bare refusal. */
  scopeRefusal?(method: string, path: string): string | null;
}

const CLI_OWNER_HEADER = "x-openmausbot-cli-owner";
const CLI_OWNER_ROUTE = /^\/api\/auth\/pairing$/;

const RELAY_TOKEN_HEADER = "x-openmausbot-relay-token";

/** The cloud Slack worker's five mutation routes. Under `service` trust with a relay token configured,
 * a session-less loopback caller reaches these only with the matching `x-openmausbot-relay-token` header. */
const SLACK_RELAY_ROUTES: ReadonlyArray<{ methods: readonly string[]; path: RegExp }> = [
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/tasks$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/messages\/guarded$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/requests\/[\w-]+\/interrupt$/ },
  { methods: ["DELETE"], path: /^\/api\/bots\/[\w-]+\/queue\/[\w-]+$/ },
  { methods: ["POST"], path: /^\/api\/threads\/[\w-]+\/respond$/ },
];

function slackRelayRoute(method: string, path: string): boolean {
  const upper = method.toUpperCase();
  return SLACK_RELAY_ROUTES.some((rule) => rule.methods.includes(upper) && rule.path.test(path));
}

const DESKTOP_OWNER_HEADER = "x-openmausbot-desktop-owner";

function mutatingPublicRoute(method: string, path: string): boolean {
  const upper = method.toUpperCase();
  if (path === "/api/automation-queues" || path.startsWith("/api/automation-queues/")) return true;
  // A legacy GET that syncs upstream state and can resume a paused turn: classify by effect, not verb.
  if (
    upper === "GET" &&
    /^\/api\/bots\/[\w-]+\/connector-cards\/[\w-]+\/status$/.test(path)
  ) return true;
  // Hands out a desktop's VNC password and control.
  if (path.startsWith("/api/desktop-viewer/")) return true;
  // Hand out a stored secret to a loopback reader: a webhook's address, a Local VM's viewer password, the keys an MCP
  // server's URL or arguments hold.
  if (upper === "GET" && (/^\/api\/webhooks\/[\w-]+\/address$/.test(path) || /^\/api\/(?:bots\/[\w-]+\/)?local-computer$/.test(path) ||
    path === "/api/telegram" || path === "/api/mcp/servers")) return true;
  // Hands out what a Grok Bot wrote about the person, from their Downloads folder.
  if (upper === "GET" && path === "/api/setup-import/grok") return true;
  // Tells how many chats answer and asks npm for engine and AI app versions: Update all's and Settings', never a local program's.
  if (path === "/api/updates/engines" || path === "/api/updates/clis") return true;
  // Holds this server's restart for an update: the updater's (Update all or the quiet install), never a local program's.
  if (path === "/api/updates/hold") return true;
  // Drives a bot's browser: a WebSocket upgrade is a GET, but what it carries is input.
  if (/^\/api\/bots\/[\w-]+\/browser\/(?:stream|desktop)$/.test(path)) return true;
  // Shows the bots' USB phone: a WebSocket upgrade is a GET that a local process could send without an Origin.
  if (/^\/api\/usb-phones\/[^/]+\/stream$/.test(path)) return true;
  if (["GET", "HEAD", "OPTIONS"].includes(upper)) return false;
  // Internal routes carry their own per-boot authorization; pairing-code exchange is public (the one-time code is its authorization).
  return !path.startsWith("/api/internal/") &&
    path !== "/api/testing/internal-capability" &&
    path !== "/api/auth/pair" &&
    path !== "/api/pair";
}

/** Whether a public read (GET /.well-known/openmausbot/environment) comes from someone signed in here, by the same rules
 * resolveRequestAuth lets them in by: a live session (bearer, or a cookie on a same-origin request), this computer's
 * desktop app, a paired phone through the companion with its token, or a non-browser caller on this machine (the CLI,
 * deploy/update.sh, a bot's shell). Renews nothing and checks no scope. Security: never a browser page or a proxied,
 * LAN or companion request without its credential. */
export function hasAuthenticatedRequest(
  req: IncomingMessage,
  options: Pick<ResolveOptions, "sessions" | "cookieName" | "loopbackMutationToken" | "companionMutationToken" | "loopbackTrust" | "trustLocalBrowser">,
): boolean {
  const bearer = bearerToken(req.headers.authorization);
  if (platformBearer(bearer)) return false;
  if (bearer?.startsWith("omb_sess_")) {
    const session = options.sessions.authenticate(bearer);
    return Boolean(session && !session.cookieOnly);
  }
  const cookie = parseCookies(headerValue(req.headers.cookie)).get(options.cookieName);
  if (cookie) return isSameOrigin(req) && Boolean(options.sessions.authenticate(cookie));
  if (isProxied(req) || !isLoopbackHost(headerValue(req.headers.host)) || !isAllowedOrigin(headerValue(req.headers.origin))) return false;
  // The companion marks everything it forwards, and adds its token only for a phone that is paired.
  if (req.headers["x-openmausbot-companion"] !== undefined || req.headers["x-openmausbot-companion-auth"] !== undefined) {
    return options.loopbackMutationToken !== undefined && req.headers["x-openmausbot-companion"] === "1"
      && secureTokenMatch(headerValue(req.headers["x-openmausbot-companion-auth"]), options.companionMutationToken ?? "");
  }
  const desktopOwner = options.loopbackMutationToken !== undefined &&
    secureTokenMatch(headerValue(req.headers[DESKTOP_OWNER_HEADER]), options.loopbackMutationToken) && fromOwnPage(req);
  if (fromBrowser(req)) return desktopOwner || (options.trustLocalBrowser === true && options.loopbackTrust !== "service");
  return true;
}

/** Creating, renaming or deleting one conversation folder, never their order. A Team Cloud
 * phone needs only its client scope here: the folder handler checks edit access to the bot. */
function isFolderEdit(method: string, path: string): boolean {
  if (method === "POST") return /^\/api\/bots\/[\w-]+\/projects$/.test(path);
  return (method === "PATCH" || method === "DELETE") && /^\/api\/bots\/[\w-]+\/projects\/(?!order$)[\w-]+$/.test(path);
}

export function resolveRequestAuth(req: IncomingMessage, options: ResolveOptions): RequestAuthResult {
  const method = req.method ?? "GET";
  const path = options.url.pathname;
  const deny = (status: 401 | 403, body: string | UserError): RequestAuthResult =>
    typeof body === "string" ? { auth: null, status, error: body } : { auth: null, status, error: body.error, errorKey: body.errorKey, errorParams: body.errorParams };

  // A presented session credential wins over the loopback rule.
  const bearer = bearerToken(req.headers.authorization);
  if (platformBearer(bearer)) return deny(403, userError("serverError.auth.lacksScope", { scope: "client" }));
  const cookie = parseCookies(headerValue(req.headers.cookie)).get(options.cookieName);
  let purpose: TicketPurpose | null = null;
  if (path === options.streamPath) purpose = "events";
  else if (options.linkPath && path === options.linkPath) purpose = "extension-link";
  const ticket = purpose ? options.url.searchParams.get("ticket") : null;
  let session: SessionRecord | null = null;
  let via: "bearer" | "cookie" | "ticket" | null = null;
  let installation: string | undefined;
  if (bearer?.startsWith("omb_sess_")) {
    session = options.sessions.authenticate(bearer);
    via = "bearer";
  } else if (ticket && purpose) {
    const redeemed = options.sessions.redeemTicket(ticket, purpose);
    session = redeemed?.session ?? null;
    installation = redeemed?.installation;
    via = "ticket";
  } else if (cookie) {
    session = options.sessions.authenticate(cookie);
    via = "cookie";
  }

  if (session && via) {
    if (via === "cookie" && !isSameOrigin(req)) return deny(403, userError("serverError.auth.crossOrigin"));
    // A browser sign-in's session is its cookie, never a bearer token.
    if (via === "bearer" && session.cookieOnly) return deny(401, userError("serverError.auth.browserSessionBearer"));
    if (via === "cookie" && session.cookieOnly && (!["GET", "HEAD", "OPTIONS"].includes(method) || mutatingPublicRoute(method, path)) &&
      !provesSameOrigin(req)) {
      return deny(403, userError("serverError.auth.browserSessionOwnPage"));
    }
    const narrowed = options.restricted?.(session, method, path, options.url) ?? null;
    if (narrowed) return deny(403, narrowed);
    const member = Boolean(session.email?.trim());
    if (session.installation && !mausbotMayReach(method, path, options.features ?? {}, member)) {
      return deny(403, options.scopeRefusal?.(method, path) ?? userError("serverError.auth.lacksScope", { scope: "admin" }));
    }
    const teamPhoneFolder = session.membershipAuthority === "team" && session.memberCheckedAt !== undefined &&
      !session.installation && isFolderEdit(method, path);
    const needed = session.installation || teamPhoneFolder ? "client" : requiredScope(method, path, options.features ?? {}, member);
    if (!session.scopes.includes(needed) && !(session.installation && session.scopes.includes("admin"))) {
      return deny(403, options.scopeRefusal?.(method, path) ?? userError("serverError.auth.lacksScope", { scope: needed }));
    }
    let speechDevice: string | undefined;
    let speechHost: string | undefined;
    const registration = isSpeechRegistration(method, path);
    if ((registration || isNativeConsentRoute(method, path)) && headerValue(req.headers.host) === "companion-relay.invalid") {
      if (registration) {
        speechHost = pairedSpeechHost(req, options.companionMutationToken);
        if (!speechHost || !session.email || session.installation) {
          return deny(403, userError("serverError.auth.invalidCompanion"));
        }
      }
      speechDevice = headerValue(req.headers["x-openmausbot-companion-device"]);
      if (via !== "bearer" || !speechDevice || !/^[\w-]{1,128}$/.test(speechDevice) ||
          !secureTokenMatch(headerValue(req.headers["x-openmausbot-companion-auth"]), options.companionMutationToken ?? "")) {
        return deny(403, userError("serverError.auth.invalidCompanion"));
      }
    }
    // Redeeming a ticket does not renew: an unattended open stream or link must not keep a session alive.
    if (via !== "ticket") options.sessions.renew(session.id);
    const scopes: readonly Scope[] = session.installation ? ["client"] : session.scopes;
    return { auth: { kind: "session", session, via, scopes, ...(speechDevice ? { speechDevice } : {}), ...(speechHost ? { speechHost } : {}), ...(installation ? { installation } : {}) }, status: 401, error: "" };
  }

  // A removed member's invalid credential must not fall back to loopback owner.
  if (via) {
    const presented = via === "bearer" ? bearer : via === "cookie" ? cookie : null;
    if (!presented && ticket && purpose === "extension-link") {
      const ended = options.sessions.ticketEnd(ticket, purpose);
      return { ...deny(401, userError(ended ? SESSION_END_KEYS[ended] : "serverError.auth.sessionExpired")), code: ended ?? "browser_link_ticket" };
    }
    if (!presented) return deny(401, userError("serverError.auth.sessionExpired"));
    const code = options.sessions.sessionEnd(presented);
    return { ...deny(401, userError(SESSION_END_KEYS[code])), code };
  }

  const proxied = isProxied(req);
  const loopback = !proxied && isLoopbackHost(headerValue(req.headers.host)) && isAllowedOrigin(headerValue(req.headers.origin));
  if (loopback) {
    const companionToken = headerValue(req.headers["x-openmausbot-companion-auth"]);
    if (companionToken && options.loopbackMutationToken !== undefined) {
      if (
        !secureTokenMatch(companionToken, options.companionMutationToken ?? "") ||
        req.headers["x-openmausbot-companion"] !== "1" ||
        !/^[\w-]{1,128}$/.test(headerValue(req.headers["x-openmausbot-companion-device"]) ?? "") ||
        (companionDenial({ path, method, authenticated: true }) && !isCompanionNotice(method, path))
      ) return deny(403, userError("serverError.auth.invalidCompanion"));
      return { auth: { kind: "loopback", scopes: LOOPBACK_SCOPES, companionDevice: headerValue(req.headers["x-openmausbot-companion-device"]) }, status: 401, error: "" };
    }
    const desktopOwner = options.loopbackMutationToken !== undefined &&
      secureTokenMatch(headerValue(req.headers[DESKTOP_OWNER_HEADER]), options.loopbackMutationToken) && fromOwnPage(req);
    if (fromBrowser(req) && !desktopOwner && !options.trustLocalBrowser) return deny(401, userError("serverError.auth.browserNotSignedIn"));
    if (options.loopbackMutationToken !== undefined && mutatingPublicRoute(method, path) && !desktopOwner) {
      return deny(403, userError("serverError.auth.desktopOrPaired"));
    }
    if (options.loopbackMutationToken === undefined && options.loopbackTrust === "service") {
      if (
        options.cliOwnerToken && CLI_OWNER_ROUTE.test(path) && ["GET", "POST"].includes(method.toUpperCase()) &&
        secureTokenMatch(headerValue(req.headers[CLI_OWNER_HEADER]), options.cliOwnerToken)
      ) {
        return { auth: { kind: "loopback", scopes: LOOPBACK_SCOPES }, status: 401, error: "" };
      }
      // The MausBot connector's licence-state read: it reaches the route, which answers only a digest of a licence this
      // server accepted (routes/license.ts), and with six fields of state, never the licence.
      if (connectorLicenseRead(method, path, headerValue(req.headers[LICENSE_PROOF_HEADER]))) {
        return { auth: { kind: "loopback", scopes: SERVICE_SCOPES, trust: "service" }, status: 401, error: "" };
      }
      // On a shared server "local" includes every bot's shell: default deny outside SERVICE_ALLOW.
      if (!serviceAllowed(method, path)) {
        return deny(403, userError("serverError.auth.sharedServerServiceOnly"));
      }
      // The cloud Slack worker's five mutation routes need its relay token when one is configured.
      if (
        options.slackRelayToken !== undefined &&
        slackRelayRoute(method, path) &&
        !secureTokenMatch(headerValue(req.headers[RELAY_TOKEN_HEADER]), options.slackRelayToken)
      ) {
        return deny(403, userError("serverError.auth.slackRelayTokenRequired"));
      }
      return { auth: { kind: "loopback", scopes: SERVICE_SCOPES, trust: "service" }, status: 401, error: "" };
    }
    const atThisComputer = req.headers["x-openmausbot-companion"] === undefined
      && (desktopOwner || (options.loopbackMutationToken === undefined && options.trustLocalBrowser === true && fromBrowser(req)));
    return {
      auth: {
        kind: "loopback", scopes: LOOPBACK_SCOPES,
        ...(desktopOwner && !fromBrowser(req) ? { desktopMain: true as const } : {}),
        ...(atThisComputer ? { desktopViewer: true as const } : {}),
      },
      status: 401, error: "",
    };
  }

  if (proxied) {
    return deny(403, userError("serverError.auth.proxyPair"));
  }
  if (!isLoopbackHost(headerValue(req.headers.host))) {
    return deny(403, userError("serverError.auth.loopbackPair"));
  }
  return deny(403, userError("serverError.auth.crossOrigin"));
}
