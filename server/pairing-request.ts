// POST /api/auth/pairing's body, read before SessionRegistry.openPairing sees it.
import { isInstallation } from "../shared/session-end.ts";
import { PAIRING_CODE_MAX_TTL_MS, SESSION_MAX_AGE_MS, type Scope } from "./sessions.ts";

export interface PairingRequest {
  label?: string;
  scopes?: Scope[];
  ttlMs?: number;
  tokenTtlMs?: number;
  installation?: string;
  renewal?: true;
}

const DAY_MS = 24 * 3_600_000;
const within = (value: unknown, min: number, max: number): number | null | undefined =>
  value === undefined ? undefined : typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : null;

/** POST /api/auth/pairing's body: `ttlMs` keeps the code open up to a day; `tokenTtlMs` makes the session it opens an
 * access token, bounded by OMB_SESSION_MAX_DAYS like every session. */
export function pairingRequest(body: unknown): PairingRequest | { error: string } {
  const record: Record<string, unknown> = body && typeof body === "object" && !Array.isArray(body) ? Object(body) : {};
  const ttlMs = within(record.ttlMs, 60_000, PAIRING_CODE_MAX_TTL_MS);
  if (ttlMs === null) return { error: "ttlMs must be a whole number of milliseconds, from one minute to 24 hours" };
  const tokenTtlMs = within(record.tokenTtlMs, 60_000, SESSION_MAX_AGE_MS);
  if (tokenTtlMs === null) return { error: `a token lasts from one minute to ${Math.floor(SESSION_MAX_AGE_MS / DAY_MS)} days on this server (OMB_SESSION_MAX_DAYS)` };
  const scopes = Array.isArray(record.scopes) ? record.scopes.filter((v): v is Scope => v === "admin" || v === "client") : undefined;
  if (record.installation !== undefined && !isInstallation(record.installation)) return { error: "installation must be a MausBot installation ID: mbx_ and 22 base64url characters" };
  if (record.renewal !== undefined && (record.renewal !== true || record.installation === undefined)) return { error: "renewal is true or absent, and only with an installation" };
  return {
    ...(typeof record.label === "string" ? { label: record.label } : {}), ...(scopes ? { scopes } : {}),
    ...(ttlMs !== undefined ? { ttlMs } : {}), ...(tokenTtlMs !== undefined ? { tokenTtlMs } : {}),
    ...(record.installation !== undefined ? { installation: record.installation as string } : {}), ...(record.renewal === true ? { renewal: true as const } : {}),
  };
}
