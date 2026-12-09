import type { SessionDeviceKind } from "../../shared/session-device.ts";
import { resolveSessionDeviceKind } from "../../shared/session-device.ts";

/** A session as GET /api/auth/sessions lists it, with what sharing this computer adds. */
export interface AccessSession {
  id: string;
  label: string;
  scopes: string[];
  createdAt: number;
  lastSeenAt: number;
  person?: string;
  token?: true;
  deviceKind?: SessionDeviceKind;
  reach?: "lan";
  audience?: "own" | "guest";
  pairedAgainAt?: number;
}

/** An open pairing as GET /api/auth/pairing lists it. */
export interface AccessPairing {
  id: string;
  createdAt: number;
  expiresAt: number;
  scopes: string[];
  reach?: "lan";
  audience?: "own" | "guest";
}

/** One row of who can use this computer: a device signed in, or a link no one has used yet. */
export type AccessRow =
  | { type: "session"; id: string; name: string; kind: "own" | "guest"; lastUsed: number; pairedAgainAt?: number; chatOnly: boolean; homeNetwork: boolean }
  | { type: "link"; id: string; kind: "own" | "guest"; expiresAt: number; chatOnly: boolean; homeNetwork: boolean };

/** A paired again device reads so for a day; after that it is like any other. */
export const PAIRED_AGAIN_SHOWN_MS = 24 * 3_600_000;

/** Computers and browsers that can use this computer, the person's own or someone else's (one paired before links said
 * whose reads as the owner's), newest use first, then the links still open. A phone has its own
 * list, a script's access token isn't a device, and the device asking is never in its own list. Only links made from
 * Share this computer are listed: a phone's code is that flow's own. */
export function accessRows(sessions: readonly AccessSession[], pairings: readonly AccessPairing[], current: string | null, now = Date.now()): AccessRow[] {
  const devices = sessions
    .filter((session) => session.id !== current && !session.token && (session.audience || resolveSessionDeviceKind(session.deviceKind, session.label) !== "phone"))
    .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
    .map((session): AccessRow => ({
      type: "session", id: session.id, name: session.person ? `${session.person} · ${session.label}` : session.label,
      kind: session.audience ?? "own", lastUsed: session.lastSeenAt,
      ...(session.pairedAgainAt && now - session.pairedAgainAt < PAIRED_AGAIN_SHOWN_MS ? { pairedAgainAt: session.pairedAgainAt } : {}),
      chatOnly: !session.scopes.includes("admin"), homeNetwork: session.reach === "lan",
    }));
  const links = pairings
    .filter((pairing) => pairing.audience && pairing.expiresAt > now)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((pairing): AccessRow => ({ type: "link", id: pairing.id, kind: pairing.audience!, expiresAt: pairing.expiresAt, chatOnly: !pairing.scopes.includes("admin"), homeNetwork: pairing.reach === "lan" }));
  return [...devices, ...links];
}
