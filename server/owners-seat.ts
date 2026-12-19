import type { RequestAuth } from "./request-auth.ts";

/** A person at the owner's seat: an admin-scoped session, or this computer's desktop viewer. Security: on a headless
 * owner-trust server a bot's shell is a loopback caller with admin scopes, so bare loopback never reveals or unmasks. */
export function atOwnersSeat(auth: RequestAuth): boolean {
  return auth.kind === "loopback" ? auth.desktopViewer === true && auth.trust === undefined : auth.scopes.includes("admin") && !auth.session.token && auth.via !== "ticket";
}
