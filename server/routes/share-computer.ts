// Share this computer (Settings → Devices): GET /api/share/addresses lists where another device can reach it, best
// first, and POST /api/share/link makes a one-time pairing link for the address the person picked. A link for the home
// network opens this computer's listener there (lan-share.ts) until no link or device made for it is left.
import { pairingLinkBase } from "../pairing-base.ts";
import type { IncomingMessage } from "node:http";
import { fromPairedDevice, isLoopbackHost, ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import { formatPairingCode, type Scope, type SessionRegistry, type ShareAudience } from "../sessions.ts";
import { lanOrigin, type LanShare } from "../lan-share.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export const SHARE_ADDRESSES_PATH = "/api/share/addresses";
export const SHARE_LINK_PATH = "/api/share/link";

/** Where another device reaches this computer: its private network (Tailscale) name, or an address on its home network. */
export interface ShareAddress {
  kind: "tailnet" | "lan";
  origin: string;
  /** It answers there now; a home-network address opens once a link is made for it. */
  open: boolean;
}

export interface ShareAddresses {
  port: number;
  addresses: ShareAddress[];
  /** This computer may open itself on the home network (its own app asks, here). */
  lanAllowed: boolean;
  /** A home-network link or device keeps the door open now. */
  lanOn: boolean;
  lanError: string | null;
}

export type ShareLinkProblem = "address" | "policy" | "lan-off" | "session-ended";

export interface ShareComputerDeps {
  port(): number;
  sessions: Pick<SessionRegistry, "openPairing" | "isLive">;
  lan: Pick<LanShare, "sync" | "state">;
  /** The private network's own origin while other computers may open this one there. */
  tailnetOrigin: () => string | null;
  /** The home network addresses, read afresh. */
  lanAddresses: () => string[];
  /** Not a Cloud, a hosted workspace or a team: a computer of the person's own. */
  lanAllowed: boolean;
  /** An organization's rule that keeps remote access off, in its words; null while none does. */
  remoteRefusal: () => string | null;
}

/** Security: only this computer's own app opens a door on its home network; a paired device (a phone the companion
 * forwards as loopback included) never does. */
const fromThisComputer = (req: IncomingMessage, auth: RequestAuth) => auth.kind === "loopback" && auth.trust !== "service" && !fromPairedDevice(req, auth);

export function shareAddresses(deps: ShareComputerDeps, req: IncomingMessage, auth: RequestAuth): ShareAddresses {
  const lan = deps.lan.state();
  const tailnet = deps.tailnetOrigin();
  const lanAllowed = deps.lanAllowed && fromThisComputer(req, auth);
  return {
    port: deps.port(),
    addresses: [
      ...(tailnet ? [{ kind: "tailnet" as const, origin: tailnet, open: true }] : []),
      ...(deps.lanAllowed ? deps.lanAddresses().map((address) => ({ kind: "lan" as const, origin: lanOrigin(address, deps.port()), open: lan.listening.includes(address) })) : []),
    ],
    lanAllowed, lanOn: lan.on, lanError: lan.error,
  };
}

/** The address a link names: one this computer listed, or one the person typed that another device could open (https
 * anywhere, or http on a private network), never one that means "this machine". */
export function linkOrigin(input: unknown, listed: readonly ShareAddress[]): { origin: string; lan: boolean } | null {
  if (typeof input !== "string" || input.length > 300) return null;
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (url.username || url.password || (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) return null;
  const own = listed.find((address) => address.origin === url.origin);
  if (own) return { origin: own.origin, lan: own.kind === "lan" };
  if (isLoopbackHost(url.host)) return null;
  const origin = pairingLinkBase(null, url.origin);
  return origin ? { origin, lan: false } : null;
}

async function link(deps: ShareComputerDeps, { req, res, auth, json, readBody }: RouteContext) {
  const refusal = deps.remoteRefusal();
  if (refusal) return json(res, 403, { error: refusal, code: "policy" satisfies ShareLinkProblem });
  const body = await readBody(req);
  if (auth.kind === "session" && !deps.sessions.isLive(auth.session.id)) {
    return json(res, 401, { error: "Your session ended. Sign in again before sharing this computer.", code: "session-ended" satisfies ShareLinkProblem });
  }
  const listed = shareAddresses(deps, req, auth);
  const chosen = linkOrigin(body?.address, listed.addresses);
  if (!chosen) return json(res, 400, { error: "That address can't be opened from another device.", code: "address" satisfies ShareLinkProblem });
  if (chosen.lan && !listed.lanAllowed) return json(res, 403, { error: "Only this computer can open itself on its home network.", code: "lan-off" satisfies ShareLinkProblem });
  // Security: only a link for the person's own computer may open an admin session; someone else's chats and approves.
  const audience: ShareAudience = body?.audience === "own" ? "own" : "guest";
  const scopes: Scope[] = audience === "own" && body?.scope !== "chat" ? ["admin", "client"] : ["client"];
  let opened: ReturnType<ShareComputerDeps["sessions"]["openPairing"]>;
  try {
    opened = deps.sessions.openPairing({ scopes, audience, ...(chosen.lan ? { homeAddress: new URL(chosen.origin).hostname } : {}) });
  } catch (error) {
    const status = (error as { status?: unknown }).status;
    if (status === 403) return json(res, 403, { error: (error as Error).message, code: "policy" satisfies ShareLinkProblem });
    throw error;
  }
  if (chosen.lan) await deps.lan.sync();
  const code = formatPairingCode(opened.code);
  const lan = deps.lan.state();
  const host = new URL(chosen.origin).hostname;
  return json(res, 200, {
    id: opened.id, code, expiresAt: opened.expiresAt, link: `${chosen.origin}/pair#code=${code}`,
    ...(chosen.lan ? { lanOpen: lan.listening.includes(host), lanError: lan.error } : {}),
  });
}

export function createShareComputerRoutes(deps: ShareComputerDeps): RouteHandler {
  return async (ctx) => {
    if (ctx.path !== SHARE_ADDRESSES_PATH && ctx.path !== SHARE_LINK_PATH) return PASS;
    if (!ownerOrAdmin(ctx.auth)) return ctx.json(ctx.res, 403, { error: "Only this computer's owner can share it." });
    if (ctx.method === "GET" && ctx.path === SHARE_ADDRESSES_PATH) return ctx.json(ctx.res, 200, shareAddresses(deps, ctx.req, ctx.auth));
    if (ctx.method === "POST" && ctx.path === SHARE_LINK_PATH) return link(deps, ctx);
    return PASS;
  };
}
