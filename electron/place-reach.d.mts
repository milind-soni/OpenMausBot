/** Why a saved computer or server can't be used now: `not-running` (it answered, nothing listens there, or a gateway
 * answered for it), `access-removed` (its sign-in was ended there), `needs-update`, `other-network` (a private network
 * other than this computer's), `tailscale-off` (here), `this-machine-only` (127.0.0.1 or localhost), `asleep` (the
 * private network lists it offline), `not-answering`, `address-unknown`, `certificate`, `something-else` (another app
 * answers there), `insecure` (plain http on the open internet, never contacted), `unreachable` (nothing more is known). */
export type PlaceReach =
  | "not-running" | "access-removed" | "needs-update" | "other-network" | "tailscale-off" | "this-machine-only" | "asleep"
  | "not-answering" | "address-unknown" | "certificate" | "something-else" | "insecure" | "unreachable";

export declare const tailnetAddress: (origin: string) => boolean;

export declare function placeReach(input: {
  origin?: string | null;
  status?: { state?: string; cause?: string; behind?: boolean } | null;
  onTailnet?: boolean;
  otherTailnet?: boolean;
  peerOnline?: boolean;
}): PlaceReach | null;
