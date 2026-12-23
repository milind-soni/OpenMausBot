import { existsSync } from "node:fs";
import { join } from "node:path";
import { hashBotApiKey as hash, type BotApiManager } from "../bot-api.ts";
import { tenantRefusal, UNNAMED_TENANT } from "../license-tenants.ts";
import { PlatformError } from "./actions.ts";
import type { Journal } from "./journal.ts";

/** Whether the workspace has a journal to read: counting tenants never makes one. */
export const journalPresent = (home: string) => existsSync(join(home, "platform-v1", "runs.db"));

/** How a tenant is counted: its ID hashed as the journal binds it, or the one unnamed tenant for no ID. */
const place = (tenant: string | null | undefined) => tenant ? hash(tenant) : UNNAMED_TENANT;

/** The tenants with an installation here: those bot-api.json names (a workspace moved without its journal included) and
 * those the journal holds (installations on hold whose credentials are gone included). All installations without a
 * tenant are together one tenant. */
export function tenantsHeld(manager: BotApiManager, journal: Journal | undefined): Set<string> {
  const held = new Set(manager.platformTenants().map(place));
  for (const tenant of journal?.tenants() ?? []) held.add(tenant ?? UNNAMED_TENANT);
  return held;
}

/** Refuses an installation that would start a tenant new to this server once the tenants allowed are in use
 * (license-tenants.ts); without `tenant` that is the unnamed one. */
export function refuseNewTenant(held: ReadonlySet<string>, tenant: string | undefined) {
  const refusal = tenantRefusal(held, place(tenant));
  if (refusal) throw new PlatformError(409, refusal.error, { limit: refusal.limit, used: refusal.used });
}
