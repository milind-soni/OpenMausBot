// Tenants on this server: the distinct tenant IDs with at least one embedded platform installation (server/platform),
// held ones included, and all installations without a tenant together as one more while any exist. One tenant is free.
// More need a licence in force (grace included) that allows them, and only the enterprise layer says how many
// (enterprise.ts licensedTenants); without the layer, a licence or such a claim, the allowance is one. Soft, like seats:
// only an installation that starts a NEW tenant past the allowance is refused. More installations for a tenant already
// here (with or without a tenant ID), rotate, recover, disable, sessions, runs, backup and restore are never checked, so a
// server over its allowance (a licence lapsed or renewed smaller, a restore) keeps every tenant it has. Removing a
// tenant's last installation gives up its place: it comes back only when there is room again.
import { licensedTenants } from "./enterprise.ts";

/** The place all installations without a tenant share; never a hashed tenant ID (those are 64 hex digits). */
export const UNNAMED_TENANT = "unnamed";

/** Where the count comes from: the platform host registers itself when it is made (null: none, for tests). */
export interface TenantSources {
  /** The tenants with an installation now, as the platform host stores them (hashed, or UNNAMED_TENANT). */
  held(): ReadonlySet<string>;
}

let sources: TenantSources | null = null;

export function registerTenantSources(next: TenantSources | null): void {
  sources = next;
}

/** How many tenants have an installation now; null before the platform host registered, or when the journal can't be
 * read (the licence route still answers). */
export function tenantsInUse(): number | null {
  try { return sources ? sources.held().size : null; } catch { return null; }
}

/** How many tenants this server may hold now, and whether a licence says so (false: the free one). */
export function tenantAllowance(now: number = Date.now()): { limit: number; licensed: boolean } {
  const licensed = licensedTenants(now);
  return licensed === null ? { limit: 1, licensed: false } : { limit: licensed, licensed: true };
}

/** Whether this server is used to serve tenants: a licence in force that includes them, or an installation here. */
export function tenantsUsedHere(): boolean {
  return licensedTenants(Date.now()) !== null || (tenantsInUse() ?? 0) > 0;
}

export interface TenantRefusal {
  /** `tenant_licence_required`: no licence allows more than the free one; `tenant_limit`: the licence's tenants are in use. */
  error: "tenant_licence_required" | "tenant_limit";
  limit: number;
  used: number;
}

/** Why an installation for `tenantHash` is refused: the tenant is new here and the allowance is used up. A tenant already
 * here is never refused, however many there are. */
export function tenantRefusal(held: ReadonlySet<string>, tenantHash: string, now: number = Date.now()): TenantRefusal | null {
  if (held.has(tenantHash)) return null;
  const { limit, licensed } = tenantAllowance(now);
  if (held.size < limit) return null;
  return { error: licensed ? "tenant_limit" : "tenant_licence_required", limit, used: held.size };
}
