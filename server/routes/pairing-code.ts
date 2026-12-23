// POST /api/auth/pairing: an admin makes a one-time code (and the links that carry it) for a device. Security: a code for a
// copy of MausBot that is not a renewal is that admin's own fresh sign-in of it, so it lifts a removal of that copy here
// (the desktop card's typed Connect asks exactly this with the owner's window sign-in); a renewal never does.
import type { IncomingMessage, ServerResponse } from "node:http";

import { phonePairingLink } from "../../shared/pairing-link.ts";
import { json, readBody } from "../harness/http.ts";
import { pairingLinkBase } from "../pairing-base.ts";
import { pairingRequest } from "../pairing-request.ts";
import type { PhoneRelay } from "../phone-relay.ts";
import { requestOrigin, type RequestAuth } from "../request-auth.ts";
import { formatPairingCode, type Scope, type SessionRegistry } from "../sessions.ts";
import { userErrorFields } from "../user-errors.ts";

export interface PairingCodeDeps {
  sessions: Pick<SessionRegistry, "isLive" | "openPairing">;
  roles?: { scopesFor(name: string): Scope[] | null };
  publicUrl(): string | null;
  serverName(): string;
  relay(): Pick<PhoneRelay, "invite" | "status"> | null;
  phoneSecretsReady(): boolean;
}

export async function createPairingCode(req: IncomingMessage, res: ServerResponse, auth: RequestAuth, deps: PairingCodeDeps): Promise<void> {
  const body = await readBody(req);
  // A session revoked while a slow client sends the body must not mint a replacement session.
  if (auth.kind === "session" && !deps.sessions.isLive(auth.session.id)) {
    return json(res, 401, { error: "Your session ended. Sign in again before creating a pairing code." });
  }
  const requested = pairingRequest(body);
  if ("error" in requested) return json(res, 400, requested);
  let effective = requested;
  if (requested.role) {
    if (!deps.roles) return json(res, 503, { error: "role store is unavailable" });
    const roleScopes = deps.roles.scopesFor(requested.role);
    if (!roleScopes) return json(res, 400, { error: `unknown role: ${requested.role}` });
    effective = { ...requested, scopes: roleScopes };
  }
  let opened: ReturnType<SessionRegistry["openPairing"]>;
  try {
    opened = deps.sessions.openPairing(effective.installation && !effective.renewal ? { ...effective, restore: true } : effective);
  } catch (error) {
    const refused = (error as { code?: unknown }).code;
    if (refused === "cloud_personal" || refused === "installation_removed") return json(res, 403, { error: (error as Error).message, code: refused, ...userErrorFields(error) });
    throw error;
  }
  const base = pairingLinkBase(deps.publicUrl(), auth.kind === "session" ? requestOrigin(req) : null);
  const code = formatPairingCode(opened.code);
  // `inviteUrl` is the custom scheme the native companion scanners accept; they cannot take a typed code.
  const serverName = deps.serverName();
  const relay = deps.relay();
  const invite = relay?.invite(opened.credential, serverName, base) ?? (base ? phonePairingLink({ address: base, token: opened.credential, name: serverName }) : null);
  return json(res, 200, {
    id: opened.id,
    code,
    credential: opened.credential,
    expiresAt: opened.expiresAt,
    ...(effective.role ? { role: effective.role } : {}),
    url: base ? `${base}/pair#code=${code}` : null,
    inviteUrl: invite,
    serverName, ...(relay ? { relay: relay.status() } : {}), phoneSecrets: deps.phoneSecretsReady(),
    hint: base
      ? null
      : "this server has no public address to put in a link: set OMB_PUBLIC_URL, or open /pair on the address you use and type the code",
  });
}
