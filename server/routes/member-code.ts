// POST /api/auth/member-code from a self-hosted member's email session: a code for that member's own copy of MausBot.
// Security: it names the copy's installation (required, and only that copy redeems it), lives three minutes, and opens a
// chat device's access (client) for that member's address, never more, whatever the member's role. The session it opens
// is checked against the live sign-in list like the member's own. A copy of MausBot makes one for itself only, and no other
// session makes one here: admins use /api/auth/pairing, and a Team Cloud member uses /api/team/phone-pairing.
import { MAUSBOT_LABEL } from "../../shared/extension-login.ts";
import { isInstallation } from "../../shared/session-end.ts";
import { formatPairingCode, type SessionRegistry } from "../sessions.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

export const MEMBER_CODE_PATH = "/api/auth/member-code";
export const MEMBER_CODE_TTL_MS = 180_000;

export interface MemberCodeRouteDeps {
  sessions: Pick<SessionRegistry, "openPairing" | "isLive">;
}

export function createMemberCodeRoutes(deps: MemberCodeRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }: RouteContext) => {
    if (method !== "POST" || path !== MEMBER_CODE_PATH) return PASS;
    const session = auth.kind === "session" ? auth.session : null;
    if (!session?.email || session.membershipAuthority !== undefined) {
      return json(res, 403, { error: "Only a session signed in with an email address makes a member code.", code: "member_code_not_member" });
    }
    if (!deps.sessions.isLive(session.id)) return json(res, 401, { error: "Your session ended. Sign in again before creating a pairing code." });
    const body = await readBody(req) as Record<string, unknown> | null;
    if (!isInstallation(body?.installation)) return json(res, 400, { error: "Send the installation of the copy of MausBot this code is for.", code: "member_code_installation" });
    if (session.installation && session.installation !== body.installation) return json(res, 403, { error: "A copy of MausBot makes a code for itself only.", code: "member_code_not_member" });
    if (!auth.scopes.includes("client")) return json(res, 403, { error: "This session can't chat here, so it makes no code.", code: "member_code_not_member" });
    let opened: ReturnType<SessionRegistry["openPairing"]>;
    try {
      opened = deps.sessions.openPairing({
        scopes: ["client"], label: MAUSBOT_LABEL, ttlMs: MEMBER_CODE_TTL_MS, installation: body.installation,
        account: { email: session.email, ...(session.userId ? { userId: session.userId } : {}) },
        ...(body.renewal === true ? { renewal: true as const } : {}),
        ...(session.role ? { role: session.role } : {}),
      });
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === "cloud_personal" || code === "installation_removed") return json(res, 403, { error: (error as Error).message, code });
      throw error;
    }
    return json(res, 200, { id: opened.id, code: formatPairingCode(opened.code), credential: opened.credential, expiresAt: opened.expiresAt, member: true });
  };
}
