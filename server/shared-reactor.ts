import type { RequestAuth } from "./request-auth.ts";

export function isSharedReactor(auth: RequestAuth, sharedMembership: boolean, cloudGuest: boolean): boolean {
  return auth.kind === "session" && (sharedMembership || cloudGuest || auth.session.authMethod === "entra-oidc");
}
