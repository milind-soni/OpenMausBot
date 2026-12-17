import type { EnvironmentDescriptor } from "../packages/phone-protocol/src/environment.ts";

/** MausBot signs in through the desktop app here: start and collect need no session; the rest is under it. */
export const EXTENSION_LOGIN_PATH = "/api/auth/extension-login";
export const EXTENSION_LOGIN_RENEW_PATH = `${EXTENSION_LOGIN_PATH}/renew`;
/** The label of every session and code MausBot holds. */
export const MAUSBOT_LABEL = "MausBot (Chrome)";

export interface ExtensionLoginStart {
  /** base64url SHA-256 of the collect verifier, 43 characters (RFC 7636 S256). */
  pkceChallenge: string;
  pkceMethod: "S256";
  /** S256 challenge for grants the extension redeems with its own verifier (hosted workspace app grants). That verifier
   * never reaches this server. */
  grantChallenge: string;
  /** The copy of MausBot asking: `mbx_` and 22 base64url characters. */
  installation: string;
  /** 1-80 characters; control and bidi characters are removed. */
  deviceName: string;
  extensionVersion: string;
}

export interface ExtensionLoginStarted {
  id: string;
  /** `ABCD-EFGH`: shown in MausBot only. The person types it on the desktop card, so they allow the copy they are looking at. */
  code: string;
  expiresAt: number;
  intervalMs: 1000;
}

/** The verifier whose S256 is the start's `pkceChallenge`: 43-128 RFC 7636 characters. */
export interface ExtensionLoginCollect { verifier: string }

export type ExtensionLoginErrorCode =
  | "extension_login_bad_request" | "extension_login_not_extension" | "extension_login_hosted" | "extension_login_not_desktop"
  | "extension_login_service_loopback" | "extension_login_remote" | "extension_login_too_many" | "extension_login_desktop_only"
  | "extension_login_gone" | "extension_login_failed" | "extension_login_denied" | "extension_login_expired"
  | "extension_login_wrong_installation" | "extension_login_desktop_away" | "extension_login_renew_waiting"
  | "extension_login_unconfirmed" | "extension_login_wrong_code";

/** Collect answers: 202 waiting, 200 allowed, 403 denied or failed, 410 expired, 404 gone. Allowed answers once. */
export type ExtensionLoginPoll =
  | { state: "waiting"; expiresAt: number }
  | ExtensionLoginAllowed
  | { state: "denied"; code: "extension_login_denied"; error: string }
  | { state: "failed"; code: "extension_login_failed"; error: string }
  | { state: "expired"; code: "extension_login_expired"; error: string }
  | { state: "gone"; code: "extension_login_gone"; error: string };

export interface ExtensionLoginAllowed {
  state: "allowed";
  /** This computer's session. Absent on a renew. */
  localSession?: { token: string; session: ExtensionSession; environment: EnvironmentDescriptor };
  /** The desktop's lending registration, for choosing which Chrome a bot uses; null when it lends nothing. */
  computerId: string | null;
  grants: ExtensionGrant[];
  failed: ExtensionGrantFailure[];
}

/** The part of a place's session record MausBot reads. */
export interface ExtensionSession {
  id: string;
  label: string;
  scopes: Array<"admin" | "client">;
  createdAt: number;
  expiresAt: number;
  installation?: string;
}

export type ExtensionGrantExchange =
  /** POST `<origin>/api/auth/pair` with `{code, label, installation}`. */
  | { kind: "pair"; code: string; expiresAt: number }
  /** Redeemed at the workspace with the `grantChallenge` verifier. */
  | { kind: "workspace"; code: string; expiresAt: number }
  /** Sign in at the place by emailed code. */
  | { kind: "email"; email: string }
  /** Asked for through renew when the person first opens the place, so connecting wakes no Cloud. */
  | { kind: "on-open" };

export interface ExtensionGrant {
  /** `(accountId ?? "none") + ":" + environmentId`. */
  placeKey: string;
  kind: "computer" | "cloud" | "team" | "workspace" | "server";
  name: string;
  color?: string;
  origin: string;
  /** What the place's identity probe must answer before anything is sent there. */
  environmentId: string;
  accountId?: string;
  role: "owner" | "admin" | "member";
  /** `desktop`: reached through the desktop app's tunnel, so only while it runs. */
  reach: "direct" | "desktop";
  exchange: ExtensionGrantExchange;
}

export interface ExtensionGrantFailure {
  placeKey: string;
  name: string;
  reason: "offline" | "asleep" | "needs-update" | "not-allowed" | "rate-limited" | "needs-app" | "error";
}

/** A waiting request as the desktop sees it: never a verifier, a token, a code for a place, or the matching code (the person
 * types that one). */
export interface ExtensionLoginWire {
  id: string;
  deviceName: string;
  extensionVersion: string;
  installation: string;
  /** Asked by a copy already signed in, for places the desktop granted it before: no card, no click. */
  renew: boolean;
  /** Renew only: the place keys asked for. */
  places?: string[];
  grantChallenge: string;
  createdAt: number;
  expiresAt: number;
}

/** Electron main's Allow, at most 64 grants. */
export interface ExtensionLoginAllowBody {
  grants: ExtensionGrant[];
  failed: ExtensionGrantFailure[];
  /** The desktop's lending registration, which only main knows. */
  computerId?: string | null;
}

export interface ExtensionLoginRenew {
  installation: string;
  /** 1-32 place keys. */
  places: string[];
  pkceChallenge: string;
  pkceMethod: "S256";
  grantChallenge: string;
}

/** Posted to Electron main over the desktop's private parent port when a copy asks to renew. */
export interface ExtensionRenewMessage {
  type: "openmausbot:extension-renew";
  id: string;
  installation: string;
  places: string[];
  grantChallenge: string;
}
