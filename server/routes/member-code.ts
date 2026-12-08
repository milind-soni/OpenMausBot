// POST /api/auth/member-code from a self-hosted member's email session: a code for that member alone. Security: the code
// carries the member's address and at most the session's own scopes, never what the body asks for, and the session it
// opens is checked against the live sign-in list like the member's own. No other session makes one here:
// admins use /api/auth/pairing, and a Team Cloud member uses /api/team/phone-pairing.
import { isInstallation } from "../../shared/session-end.ts";
import { formatPairingCode, type SessionRegistry } from "../sessions.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

export const MEMBER_CODE_PATH = "/api/auth/member-code";
const LABEL_MAX = 80;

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
    const installation = isInstallation(body?.installation) ? body.installation : undefined;
    let opened: ReturnType<SessionRegistry["openPairing"]>;
    try {
      opened = deps.sessions.openPairing({
        scopes: [...auth.scopes], label: typeof body?.label === "string" ? body.label.slice(0, LABEL_MAX) : "",
        account: { email: session.email, ...(session.userId ? { userId: session.userId } : {}) },
        ...(installation ? { installation, ...(body?.renewal === true ? { renewal: true as const } : {}) } : {}),
      });
    } catch (error) {
      if ((error as { code?: unknown }).code === "cloud_personal") return json(res, 403, { error: (error as Error).message, code: "cloud_personal" });
      throw error;
    }
    return json(res, 200, { id: opened.id, code: formatPairingCode(opened.code), credential: opened.credential, expiresAt: opened.expiresAt, member: true });
  };
}
