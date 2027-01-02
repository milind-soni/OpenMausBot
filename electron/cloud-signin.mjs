// The email-code sign-in the phone apps use (openmaus-cloud server/cloud-app-signin.ts), typed into the app: it ends in
// the same omc_ device token as the browser approval. The attempt and the token stay in main; the page sees outcomes only.
export const SIGN_IN_START = "/api/cloud/app/sign-in/start";
export const SIGN_IN_VERIFY = "/api/cloud/app/sign-in/verify";
/** The Admin's code tries per email (Better Auth emailOTP `allowedAttempts`, server/auth.ts); the sixth answer is "expired". */
export const SIGN_IN_TRIES = 5;
const ATTEMPT = /^[A-Za-z0-9_-]{43}$/;
const APP_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,39}$/;
// oxlint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x1f\x7f]/;
const EMAIL = /^[^\s@]{1,64}@[^\s@.]+(?:\.[^\s@.]+)+$/;

/** An address the Admin's own check would take, lower-cased; anything else is no address. */
export function cleanEmail(value) {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && !CONTROL.test(email) && EMAIL.test(email) ? email : null;
}

/** Eight digits, as typed or pasted with spaces or a dash; anything else is no code. */
export function cleanCode(value) {
  if (typeof value !== "string" || value.length > 32) return null;
  const digits = value.replace(/[\s-]/g, "");
  return /^\d{8}$/.test(digits) ? digits : null;
}

/** What the Admin needs to name this computer; the app's own version, or a neutral one it accepts. */
export function signInIdentity({ deviceName, platform, appVersion }) {
  if (typeof deviceName !== "string" || !deviceName.trim() || deviceName.length > 100 || CONTROL.test(deviceName)) return null;
  if (!["darwin", "win32", "linux"].includes(platform)) return null;
  return { deviceName, platform, appVersion: typeof appVersion === "string" && APP_VERSION.test(appVersion) ? appVersion : "0.0.0" };
}

/** The start answer, or null: the attempt, how long it lasts, when a new code may be sent, and whether new accounts
 * are open (closed, a code reaches only an address that already has one: the Admin answers the same either way). */
export function parseSignInStart(result) {
  if (result?.cloudContractVersion !== 1 || !ATTEMPT.test(result.attempt ?? "")) return null;
  const expiresIn = Number.isSafeInteger(result.expiresIn) && result.expiresIn >= 60 && result.expiresIn <= 3600 ? result.expiresIn : null;
  const resendAfter = Number.isSafeInteger(result.resendAfter) && result.resendAfter >= 0 && result.resendAfter <= 600 ? result.resendAfter : 30;
  return expiresIn ? { attempt: result.attempt, expiresIn, resendAfter, signupOpen: result.signupOpen !== false } : null;
}

/** Only the Admin's own JSON answer names a reason; a page from in between is a failure to reach it. */
const said = (error, status, code) => !error?.opaque && error?.status === status && (code === undefined || error.code === code);
/** Where the email route does not exist (an older or single sign-on Admin), the browser approval is the way in. */
const noEmailRoute = error => [404, 405, 501].includes(error?.status) && (error.opaque || error.code === "unsupported" || error.code === "not_found" || error.code === undefined);

/** `unreachable`: the request ended with no error status to read. Nothing answered, or something in between did: a captive
 * portal's 200 page, a proxy's 407 (fetch rejects it), a page over the size limit. An error status nobody planned for is `failed`. */
export function startFailure(error) {
  if (said(error, 403, "sso")) return "sso";
  if (said(error, 429)) return "rate-limited";
  if (noEmailRoute(error)) return "browser";
  if (said(error, 400, "invalid_request")) return "check-email";
  if (said(error, 503, "mail_unavailable")) return "mail-unavailable";
  return error?.status === undefined ? "unreachable" : "failed";
}

export function verifyFailure(error) {
  if (said(error, 400, "invalid_code")) return "wrong-code";
  if (said(error, 410)) return "expired";
  if (said(error, 403, "sso")) return "sso";
  if (said(error, 403, "two_factor")) return "two-factor";
  if (said(error, 403, "signup_closed")) return "signup-closed";
  if (said(error, 403, "device_limit")) return "device-limit";
  if (said(error, 429)) return "rate-limited";
  if (noEmailRoute(error)) return "browser";
  return "failed";
}

/** Why a new sign-in can't start now, or null: `busy` (a saved sign-in is being read or saved: a moment), `signed-in`,
 * `saved` (a saved sign-in this computer can't read or remove, until it is cleared) or `connecting` (one in the browser). */
export function signInBlock({ closed, restoring, issued, grant, cleanupNeeded, connecting = false }) {
  if (closed || restoring || issued) return "busy";
  if (grant) return "signed-in";
  if (cleanupNeeded) return "saved";
  return connecting ? "connecting" : null;
}

/** A saved sign-in that can't be read is never removed by itself (a keychain or keyring may only be locked or not up yet, a
 * file only held for a moment): clearing it is offered only after RESET_AFTER_TRIES failed reads AND RESET_AFTER_MS, on every
 * platform. A key that can never open it (Windows after a reinstall) is removed by itself already, so this is the rare rest. */
export const RESET_AFTER_TRIES = 3, RESET_AFTER_MS = 2 * 60_000;
export const resetOffered = ({ failures, since, now }) => failures >= RESET_AFTER_TRIES && now - since >= RESET_AFTER_MS;

/** How long Clear waits for a read of the saved sign-in already under way (an unanswered keychain prompt, a keyring that
 * hangs) before it clears anyway. */
export const READ_WAIT_MS = 5_000;
/** Resolves once `promise` settles, or after `ms`, whichever is first; never rejects. */
export const settledWithin = (promise, ms) => new Promise((done) => {
  const timer = setTimeout(done, ms); timer.unref?.();
  Promise.resolve(promise).then(done, done).finally(() => clearTimeout(timer));
});

/** A request to the Admin that failed, for the log: its status (and whether the answer was the Admin's own), or the network
 * error's code (a certificate, a name not found, a timeout). Never an address, an email or a token. */
export function failureKind(error) {
  if (Number.isSafeInteger(error?.status)) return `HTTP ${error.status}${error.opaque ? " (not the Admin's own answer)" : /^[a-z_]{1,40}$/.test(error.code ?? "") ? ` ${error.code}` : ""}`;
  // Electron 43's fetch gives Chromium's network error only as the message.
  const chromium = /^net::(ERR_\w+)$/.exec(error?.message ?? "");
  if (chromium) return chromium[1];
  const named = [error?.cause?.code, error?.code, error?.cause?.name, error?.name].find(value => typeof value === "string" && /^[A-Za-z_]{1,60}$/.test(value));
  return named ?? "error";
}

export function verificationWarning(error, { adopting, issued }) {
  if (!adopting) return `[cloud] email sign-in verification failed: ${failureKind(error)}`;
  return issued ? "[cloud] email sign-in grant could not be saved" : "[cloud] email sign-in grant was invalid";
}

/** An answer's Retry-After in whole seconds (seconds or an HTTP date), or undefined. */
export function retryAfterSeconds(headers, now = Date.now()) {
  const value = headers?.get?.("retry-after")?.trim();
  if (!value) return undefined;
  const seconds = /^\d{1,7}$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - now) / 1000);
  return Number.isFinite(seconds) ? Math.max(0, seconds) : undefined;
}
