// Why a computer or server saved by hand can't be used right now, as one code the rail, the Devices row and the
// Connection check all word alike. Only what a check really saw: a cause it did not see stays the plain "can't reach".
import { isLoopbackHost } from "./server-address.mjs";
import { inTailscaleRange, isTailnetName } from "./tailnet.mjs";

const hostOf = (origin) => {
  try { return new URL(origin).hostname.replace(/^\[|\]$/g, ""); } catch { return ""; }
};

/** Reached only through a private network (Tailscale): its name or one of its addresses. */
export const tailnetAddress = (origin) => {
  const host = hostOf(origin);
  return isTailnetName(host) || inTailscaleRange(host);
};

/**
 * `status`: the saved-server check's row (`state`, `cause`, `behind`). `onTailnet`: this computer is on a private
 * network now (undefined: not known here). `otherTailnet`: the address is on a private network other than this
 * computer's. `peerOnline`: what the private network says of that computer (undefined: it wasn't asked or doesn't list it).
 * @param {{ origin?: string | null, status?: { state?: string, cause?: string, behind?: boolean } | null, onTailnet?: boolean, otherTailnet?: boolean, peerOnline?: boolean }} input
 * @returns {import("./place-reach.d.mts").PlaceReach | null}
 */
export function placeReach({ origin = null, status = null, onTailnet, otherTailnet = false, peerOnline }) {
  const state = status?.state;
  if (state === "signedOut") return "access-removed";
  if (state === "insecure") return "insecure";
  const failing = state === "cantReach";
  if (otherTailnet && (failing || !state || state === "checking")) return "other-network";
  if (!failing) return state === "connected" && status?.behind ? "needs-update" : null;
  if (origin && isLoopbackHost(hostOf(origin))) return "this-machine-only";
  const tailnet = Boolean(origin) && tailnetAddress(origin);
  switch (status?.cause) {
    case "refused":
    case "proxy":
      return "not-running";
    case "dns":
      return tailnet ? (onTailnet === false ? "tailscale-off" : "other-network") : "address-unknown";
    case "timeout":
    case "noRoute":
      if (tailnet && onTailnet === false) return "tailscale-off";
      return tailnet && peerOnline === false ? "asleep" : "not-answering";
    case "certificate":
      return "certificate";
    case "notMausBot":
      return "something-else";
    default:
      return "unreachable";
  }
}
