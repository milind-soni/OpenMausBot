// Entry point core loads when this folder exists: the configured license key
// becomes entitlements, or a thrown message tells the operator what to fix.
import { tenantsClaimMalformed, verifyLicenseKey } from "./license.ts";
export { createWorkspaceAccess } from "./workspace-access.ts";
export { startLicenseRenewal } from "./renewal.ts";

export interface RegisteredLayer {
  customer: string;
  features: string[];
  expiresAt: string | null;
  seats?: number;
  tenants?: number;
  /** Days of grace the licence asks for (0 to 14); core applies it only where automatic renewal runs (server/enterprise.ts). */
  graceDays?: number;
  /** The https address automatic renewal asks (renewal.ts). */
  refresh?: string;
  /** A problem with the licence that does not refuse it, for core to log once and report as the licence's notice. */
  warning?: string;
  plan?: string;
  sub?: string;
  server?: string;
  /** Core orders licences by these: the issue date, then `iat` when both carry it. */
  issued: string;
  iat?: number;
}

const TENANTS_MALFORMED = "the licence's tenants claim is not a whole number of at least 1, so it allows one tenant; ask for the key to be reissued";

/** The longest grace core may ask for; a larger number is clamped, never trusted. */
const MAX_GRACE_DAYS = 14;
const DAY_MS = 24 * 60 * 60_000;

export function register(options: { licenseKey: string | undefined; graceDays?: number; now?: number }): RegisteredLayer | null {
  if (!options.licenseKey) return null;
  // Core keeps a recently expired key working while the operator renews it;
  // only the expiry comparison moves that many days earlier.
  const graceDays = Math.min(MAX_GRACE_DAYS, Math.max(0, Number.isFinite(options.graceDays) ? options.graceDays! : 0));
  const claims = verifyLicenseKey(options.licenseKey, { now: new Date((options.now ?? Date.now()) - graceDays * DAY_MS) });
  return {
    customer: claims.customer, features: claims.features, expiresAt: claims.expires,
    ...(claims.seats !== undefined ? { seats: claims.seats } : {}),
    ...(claims.tenants !== undefined ? { tenants: claims.tenants } : {}),
    ...(claims.graceDays !== undefined ? { graceDays: claims.graceDays } : {}),
    ...(claims.refresh !== undefined ? { refresh: claims.refresh } : {}),
    ...(tenantsClaimMalformed(options.licenseKey) ? { warning: TENANTS_MALFORMED } : {}),
    ...(claims.plan !== undefined ? { plan: claims.plan } : {}),
    ...(claims.sub !== undefined ? { sub: claims.sub } : {}),
    ...(claims.server !== undefined ? { server: claims.server } : {}),
    issued: claims.issued,
    ...(claims.iat !== undefined ? { iat: claims.iat } : {}),
  };
}

/** How many tenants a licence in force allows: its `tenants` claim, and nothing beyond core's one without it. Core asks
 * only while the licence works (grace included); the count and the refusal are core's (server/license-tenants.ts). */
export function allowedTenants(layer: Pick<RegisteredLayer, "tenants">): number | null {
  return layer.tenants !== undefined && Number.isSafeInteger(layer.tenants) && layer.tenants >= 1 ? layer.tenants : null;
}
