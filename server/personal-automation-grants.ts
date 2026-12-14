import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";

export const PERSONAL_AUTOMATION_GRANTS_FILE = "personal-automation-grants.json";

const principalSchema = z.object({
  issuer: z.string().url().max(2_048),
  tenantId: z.string().min(1).max(200),
  objectId: z.string().min(1).max(200),
  person: z.string().min(1).max(200),
}).strict();

const grantSchema = principalSchema.extend({
  grantId: z.string().regex(/^(?:routine|webhook):[\w-]+$/),
  automationId: z.string().min(1).max(200),
  purpose: z.enum(["routine", "webhook"]),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
}).strict();

const fileSchema = z.object({ version: z.literal(1), grants: z.array(grantSchema) }).strict();

export type AutomationGrantPurpose = "routine" | "webhook";
export type AutomationGrantPrincipal = z.input<typeof principalSchema>;
export type PersonalAutomationGrant = z.output<typeof grantSchema>;

export function automationGrantId(purpose: AutomationGrantPurpose, automationId: string): string {
  return `${purpose}:${automationId}`;
}

export class PersonalAutomationGrantStore {
  readonly #file: string;
  readonly #now: () => number;
  #grants = new Map<string, PersonalAutomationGrant>();
  #unreadable = false;

  constructor(options: { file?: string; now?: () => number } = {}) {
    this.#file = options.file ?? join(DATA_DIR, PERSONAL_AUTOMATION_GRANTS_FILE);
    this.#now = options.now ?? Date.now;
    try {
      const parsed = fileSchema.safeParse(JSON.parse(readFileSync(this.#file, "utf8")));
      if (!parsed.success) throw new Error("invalid grant document");
      for (const grant of parsed.data.grants) {
        if (grant.grantId !== automationGrantId(grant.purpose, grant.automationId) || this.#grants.has(grant.grantId)) throw new Error("grant binding mismatch");
        this.#grants.set(grant.grantId, grant);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.#unreadable = true;
    }
  }

  get file(): string { return this.#file; }

  list(): PersonalAutomationGrant[] {
    return [...this.#grants.values()].map((grant) => ({ ...grant }));
  }

  resolve(grantId: string): PersonalAutomationGrant {
    if (this.#unreadable) throw Object.assign(new Error("Personal automation grants could not be read; repair the grant store before use."), { status: 503 });
    const grant = this.#grants.get(grantId);
    if (!grant) throw Object.assign(new Error("This automation has no personal LiteLLM grant. Its owner must explicitly enable it again."), { status: 409 });
    return { ...grant };
  }

  issue(purpose: AutomationGrantPurpose, automationId: string, principal: AutomationGrantPrincipal): PersonalAutomationGrant {
    if (this.#unreadable) throw Object.assign(new Error("Personal automation grants could not be read; repair the grant store before use."), { status: 503 });
    const parsed = principalSchema.safeParse(principal);
    if (!parsed.success) throw Object.assign(new Error("A verified Entra identity is required for a personal automation grant."), { status: 403 });
    let issuer: URL;
    try { issuer = new URL(parsed.data.issuer); } catch { throw Object.assign(new Error("A verified Entra identity is required for a personal automation grant."), { status: 403 }); }
    if (issuer.protocol !== "https:" || issuer.username || issuer.password || issuer.search || issuer.hash) {
      throw Object.assign(new Error("A verified Entra identity is required for a personal automation grant."), { status: 403 });
    }
    const grantId = automationGrantId(purpose, automationId);
    const previous = this.#grants.get(grantId);
    if (previous && previous.person !== parsed.data.person) {
      throw Object.assign(new Error("Only the automation grant owner can re-enable this personal credential grant."), { status: 403 });
    }
    const now = this.#now();
    const grant: PersonalAutomationGrant = {
      ...parsed.data, grantId, automationId, purpose,
      createdAt: previous?.createdAt ?? now, updatedAt: now,
    };
    this.#grants.set(grantId, grant);
    try { this.#save(); } catch (error) {
      if (previous) this.#grants.set(grantId, previous); else this.#grants.delete(grantId);
      throw error;
    }
    return { ...grant };
  }

  revoke(grantId: string): boolean {
    if (this.#unreadable) return false;
    const previous = this.#grants.get(grantId);
    if (!previous) return false;
    this.#grants.delete(grantId);
    try { this.#save(); } catch (error) {
      this.#grants.set(grantId, previous);
      throw error;
    }
    return true;
  }

  revokeAutomation(purpose: AutomationGrantPurpose, automationId: string): boolean {
    return this.revoke(automationGrantId(purpose, automationId));
  }

  revokePerson(person: string): number {
    const ids = [...this.#grants.values()].filter((grant) => grant.person === person).map((grant) => grant.grantId);
    for (const id of ids) this.revoke(id);
    return ids.length;
  }

  #save(): void {
    mkdirSync(dirname(this.#file), { recursive: true });
    writeFileAtomic(this.#file, `${JSON.stringify({ version: 1, grants: this.list() }, null, 2)}\n`, { mode: 0o600 });
  }
}
