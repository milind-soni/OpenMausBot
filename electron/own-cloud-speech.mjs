/** What the server's own answer (GET /api/auth/session) means for the owner of a personal My Cloud: "none" when it takes
 * their speech with no emailed approval, "old" when it is a Cloud from before it could (a newer one always answers
 * `speechApproval`), null everywhere else. */
export function ownCloudApproval(auth) {
  if (auth?.kind !== "session" || auth.cloudHome !== true || auth.via !== "cookie" || auth.cloudGuest || auth.hosted ||
      auth.speechPortal || auth.team || auth.teamSignIn || auth.email || typeof auth.id !== "string" || !auth.id ||
      !Array.isArray(auth.scopes) || !auth.scopes.includes("admin") || !auth.scopes.includes("client")) return null;
  if (auth.speechApproval === "none") return "none";
  return auth.speechApproval === undefined && !auth.speechOwner ? "old" : null;
}

const ANSWER_MS = 10_000;

/** Asked over the call's own transport to the confirmed server, never through the page. Throws when it can't be reached. */
export async function readOwnCloudApproval(origin, call, fetch) {
  const response = await fetch(origin + "/api/auth/session", { method: "GET", signal: AbortSignal.any([call.signal, AbortSignal.timeout(ANSWER_MS)]), cache: "no-store", redirect: "error" });
  if (response.status !== 200 || response.redirected) throw new Error("Session unavailable");
  const auth = await response.json();
  if (!call.current()) throw new Error("Call ended");
  return ownCloudApproval(auth);
}
