import { createHash } from "node:crypto";

/** The name of a server's session cookie, with OMB_HOST_ONLY_COOKIE=1 on that server or without. */
const isSignIn = name => /^(?:__Host-)?omb_session_/.test(name);
const fingerprint = cookie => createHash("sha256").update(cookie.value).digest("hex");
const key = cookie => JSON.stringify([cookie.name, cookie.domain, cookie.path]);

export function snapshotSignIns(cookies) {
  return new Map(cookies.filter(cookie => isSignIn(cookie.name)).map(cookie => [key(cookie), fingerprint(cookie)]));
}

export function signInChanged(origin, signIns, cookie, cause, removed) {
  if (!isSignIn(cookie?.name)) return false;
  const hostname = new URL(origin).hostname;
  const domain = cookie.domain?.replace(/^\./, "");
  if (domain && hostname !== domain && (cookie.hostOnly || !hostname.endsWith("." + domain))) return false;
  // Chromium reports renewal as removal followed by insertion of the same value.
  return removed ? cause !== "overwrite" : signIns?.get(key(cookie)) !== fingerprint(cookie);
}
