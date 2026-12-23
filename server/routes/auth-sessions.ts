import type { PhoneRelay } from "../phone-relay.ts";
import { clearSessionCookie } from "../request-auth.ts";
import type { Scope, SessionRecord, SessionRegistry } from "../sessions.ts";
import { createPairingCode } from "./pairing-code.ts";
import { PASS, type RouteHandler } from "./pass.ts";

export interface AuthSessionRouteDeps {
  sessions: Pick<
    SessionRegistry,
    "isLive" | "openPairing" | "issueStreamTicket" | "revoke" | "openPairings" | "cancelPairing" | "list" | "removeDevice"
  >;
  roles?: { scopesFor(name: string): Scope[] | null };
  cookieName: string;
  publicUrl(): string | null;
  serverName(): string;
  relay(): Pick<PhoneRelay, "invite" | "status"> | null;
  phoneSecretsReady(): boolean;
  sessionPersonName(session: SessionRecord): string;
}

export function createAuthSessionRoutes(deps: AuthSessionRouteDeps): RouteHandler {
  const { sessions, roles, cookieName, publicUrl, serverName, relay, phoneSecretsReady, sessionPersonName } = deps;
  return async ({ req, res, path, method, auth, json }) => {
    if (method === "POST" && path === "/api/auth/stream-ticket") {
      if (auth.kind === "loopback") return json(res, 200, { ticket: null, reason: "loopback needs no ticket" });
      return json(res, 200, sessions.issueStreamTicket(auth.session.id));
    }
    if (method === "POST" && path === "/api/auth/logout") {
      if (auth.kind === "session") sessions.revoke(auth.session.id);
      res.setHeader("set-cookie", clearSessionCookie(cookieName));
      return json(res, 200, { ok: true });
    }
    if (method === "POST" && path === "/api/auth/pairing") {
      return createPairingCode(req, res, auth, { sessions, roles, publicUrl, relay, phoneSecretsReady, serverName });
    }
    if (method === "GET" && path === "/api/auth/pairing") {
      const activeRelay = relay();
      return json(res, 200, {
        pairings: sessions.openPairings(),
        publicUrl: publicUrl(),
        ...(activeRelay ? { relay: activeRelay.status() } : {}),
      });
    }
    let m = path.match(/^\/api\/auth\/pairing\/([\w-]+)$/);
    if (m && method === "DELETE") {
      const cancelled = sessions.cancelPairing(m[1]!);
      return json(res, cancelled ? 200 : 404, cancelled ? { ok: true } : { error: "no such pairing code" });
    }
    if (method === "GET" && path === "/api/auth/sessions") {
      return json(res, 200, {
        sessions: sessions.list(sessionPersonName),
        current: auth.kind === "session" ? auth.session.id : null,
      });
    }
    m = path.match(/^\/api\/auth\/sessions\/([\w-]+)$/);
    if (m && method === "DELETE") {
      const revoked = sessions.removeDevice(m[1]!);
      if (auth.kind === "session" && auth.session.id === m[1]!) {
        res.setHeader("set-cookie", clearSessionCookie(cookieName));
      }
      return json(res, revoked ? 200 : 404, revoked ? { ok: true } : { error: "no such session" });
    }
    return PASS;
  };
}
