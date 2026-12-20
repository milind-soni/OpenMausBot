import { createHash } from "node:crypto";

const fingerprint = cookie => createHash("sha256").update(cookie.value).digest("hex");
const key = cookie => JSON.stringify([cookie.name, cookie.domain, cookie.path]);

export function snapshotSignIns(cookies) {
  return new Map(cookies.filter(cookie => cookie.name.startsWith("omb_session_")).map(cookie => [key(cookie), fingerprint(cookie)]));
}

export function signInChanged(origin, signIns, cookie, cause, removed) {
  if (!cookie?.name?.startsWith("omb_session_")) return false;
  const hostname = new URL(origin).hostname;
  const domain = cookie.domain?.replace(/^\./, "");
  if (domain && hostname !== domain && (cookie.hostOnly || !hostname.endsWith("." + domain))) return false;
  // Chromium reports renewal as removal followed by insertion of the same value.
  return removed ? cause !== "overwrite" : signIns?.get(key(cookie)) !== fingerprint(cookie);
}
