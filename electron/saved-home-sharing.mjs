// A saved home that stops being its one owner's alone keeps its choice and its finished move, but automatic lending
// ends. Its own answer is the only thing that may say it is still that same server; a fresh grant needs the person.
import { ownServerRefusal } from "./own-server-refusal.mjs";

/** Automatic lending ended because other people sign in there now: the same server and pairing, not another address. */
export const NOT_SOLE_OWNER = "not-sole-owner";

export function isOwnershipStop(reason) {
  return reason === NOT_SOLE_OWNER || reason === "not-own";
}

/** Why this desktop's sign-in at its saved home may no longer be lent automatically: "machine-changed" (another server
 * answers at that address), "not-own" (not this person's admin pairing), NOT_SOLE_OWNER (still that server and pairing,
 * but others sign in there too), or null while it is still theirs alone. */
export function savedHomeOwnershipProblem(auth, environmentId, expectedEnvironmentId) {
  if (environmentId !== expectedEnvironmentId) return "machine-changed";
  if (auth?.kind !== "session" || !Array.isArray(auth.scopes) || !auth.scopes.includes("admin")) return "not-own";
  return auth.own === true ? null : NOT_SOLE_OWNER;
}

/** The same question for a server of the person's own that is not their saved home: its sign-in's answer, in one word. */
export function ownServerProblem(auth) {
  const refusal = ownServerRefusal(auth);
  return refusal === null ? null : refusal === "shared" ? NOT_SOLE_OWNER : "not-own";
}

/** The error for an automatic grant to the saved home whose fresh answer no longer allows it. */
export function savedHomeIdentityError(auth, environmentId, expectedEnvironmentId, t) {
  const problem = savedHomeOwnershipProblem(auth, environmentId, expectedEnvironmentId);
  if (problem === null) return null;
  const message = problem === NOT_SOLE_OWNER ? t("native.lend.notSoleOwner") : problem === "machine-changed" ? t("native.lend.homeChanged") : t("native.lend.notOwnServer");
  return Object.assign(new Error(message), { problem });
}

/** An automatic grant ended because the saved home lost single-owner status: nothing it lent stays on the record, so
 * the fresh per-person flow starts with folders, terminal, apps and screen, Chrome and the internet all off. */
export function stoppedForOwnership(record, at, reason = NOT_SOLE_OWNER) {
  return { ...record, enabled: false, folders: [], terminal: false, computer: false, internet: false, chrome: false, stopped: { reason, at } };
}

/** Declining a server offer clears capabilities while preserving explicit-consent and not-sole-owner stop markers. */
export function declinedGrant(prev, info) {
  return {
    ...info,
    enabled: false,
    folders: [],
    terminal: false,
    computer: false,
    ...(prev?.explicit === true ? { explicit: true } : {}),
    ...(isOwnershipStop(prev?.stopped?.reason) ? { stopped: prev.stopped } : {}),
  };
}
