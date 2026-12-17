/** A copy of MausBot, the Chrome extension: `mbx_` and 128 random bits, base64url. Not a secret: it attributes a copy's
 * sessions and lets a place remove them together. Bound to every code issued for that copy. */
export const INSTALLATION_PATTERN = /^mbx_[A-Za-z0-9_-]{22}$/;

export function isInstallation(value: unknown): value is string {
  return typeof value === "string" && INSTALLATION_PATTERN.test(value);
}

/** Why a presented session credential no longer authenticates: the `code` on the gate's 401. Every one is a 401; a client
 * re-pairs by itself only after `session_expired` or `session_role_changed`, and never after `session_unknown`, so a
 * silent re-pair can't undo a removal. */
export type SessionEndCode =
  /** Its time ran out. */
  | "session_expired"
  /** The team's roster check, or the Admin's own pairing, found its person at another role. */
  | "session_role_changed"
  /** Signed out, removed from Devices, paired again, membership lost, or its grant ended. */
  | "session_revoked"
  /** Its installation was removed from this place. */
  | "installation_removed"
  /** Its person is no longer in this team. */
  | "team_left"
  /** Never issued here, or ended so long ago that this place forgot it. */
  | "session_unknown";

export type SessionEndReason = Exclude<SessionEndCode, "session_unknown">;
export const SESSION_END_REASONS = ["session_expired", "session_role_changed", "session_revoked", "installation_removed", "team_left"] as const satisfies readonly SessionEndReason[];
