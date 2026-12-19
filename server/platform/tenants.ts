import { existsSync } from "node:fs";
import { join } from "node:path";
import { hashBotApiKey as hash, type BotApiManager } from "../bot-api.ts";
import { tenantRefusal } from "../license-tenants.ts";
import { PlatformError } from "./actions.ts";
import type { Journal } from "./journal.ts";

/** Whether the workspace has a journal to read: counting tenants never makes one. */
export const journalPresent = (home: string) => existsSync(join(home, "platform-v1", "runs.db"));

/** The tenants with an installation here, hashed as the journal binds them: those bot-api.json names (a workspace moved
 * without its journal included) and those the journal holds (installations on hold whose credentials are gone included). */
export function tenantsHeld(manager: BotApiManager, journal: Journal | undefined): Set<string> {
  const held = new Set(manager.platformTenants().map(tenant => hash(tenant)));
  for (const tenant of journal?.tenants() ?? []) held.add(tenant);
  return held;
}

/** Refuses an installation for a tenant new to this server once the tenants allowed are in use (license-tenants.ts). */
export function refuseNewTenant(held: ReadonlySet<string>, tenant: string) {
  const refusal = tenantRefusal(held, hash(tenant));
  if (refusal) throw new PlatformError(409, refusal.error, { limit: refusal.limit, used: refusal.used });
}
