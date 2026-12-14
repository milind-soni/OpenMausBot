import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { personKey } from "./person-key.ts";

export const PERSONAL_AUTOMATION_GRANTS_FILE = "personal-automation-grants.json";
export const PERSONAL_AUTOMATION_IDENTITIES_FILE = "personal-automation-identities.json";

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
const identitySchema = principalSchema.extend({
  email: z.string().email().max(254),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
}).strict();
const identityFileSchema = z.object({ version: z.literal(1), identities: z.array(identitySchema) }).strict();
type VerifiedAutomationIdentity = z.output<typeof identitySchema>;

export type AutomationGrantPurpose = "routine" | "webhook";
export type AutomationGrantPrincipal = z.input<typeof principalSchema>;
export type PersonalAutomationGrant = z.output<typeof grantSchema>;

export function automationGrantId(purpose: AutomationGrantPurpose, automationId: string): string {
  return `${purpose}:${automationId}`;
}

export function revokePersonalAutomationGrantsForEmail(
  grants: PersonalAutomationGrantStore,
  sessions: { list(): ReadonlyArray<{ email?: string; personId?: string }> },
  email: string,
): number {
  const address = email.trim().toLowerCase();
  const people = new Set<string>([personKey({ id: "", email: address }), ...grants.stablePeopleForEmail(address)]);
  for (const session of sessions.list()) {
    if (session.email?.trim().toLowerCase() === address && session.personId) people.add(session.personId);
  }
  let revoked = 0;
  for (const person of people) revoked += grants.revokePerson(person);
  return revoked;
}

export class PersonalAutomationGrantStore {
  readonly #file: string;
  readonly #identityFile: string;
  readonly #now: () => number;
  #grants = new Map<string, PersonalAutomationGrant>();
  #identities = new Map<string, VerifiedAutomationIdentity>();
  #unreadable = false;
  #identitiesUnreadable = false;

  constructor(options: { file?: string; identityFile?: string; now?: () => number } = {}) {
    this.#file = options.file ?? join(DATA_DIR, PERSONAL_AUTOMATION_GRANTS_FILE);
    this.#identityFile = options.identityFile ?? join(dirname(this.#file), PERSONAL_AUTOMATION_IDENTITIES_FILE);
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
    try {
      const parsed = identityFileSchema.safeParse(JSON.parse(readFileSync(this.#identityFile, "utf8")));
      if (!parsed.success) throw new Error("invalid identity document");
      for (const identity of parsed.data.identities) {
        const key = `${identity.email}\0${identity.person}`;
        const previous = this.#identities.get(key);
        if (previous && JSON.stringify(previous) !== JSON.stringify(identity)) throw new Error("conflicting identity binding");
        this.#identities.set(key, identity);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.#identitiesUnreadable = true;
    }
  }

  get file(): string { return this.#file; }
  get identityFile(): string { return this.#identityFile; }

  stablePeopleForEmail(email: string): string[] {
    if (this.#identitiesUnreadable) throw Object.assign(new Error("Verified personal automation identities could not be read; repair the identity store before offboarding."), { status: 503 });
    const address = email.trim().toLowerCase();
    return [...new Set([...this.#identities.values()].filter((identity) => identity.email === address).map((identity) => identity.person))];
  }

  list(): PersonalAutomationGrant[] {
    return [...this.#grants.values()].map((grant) => ({ ...grant }));
  }

  resolve(grantId: string): PersonalAutomationGrant {
    if (this.#unreadable) throw Object.assign(new Error("Personal automation grants could not be read; repair the grant store before use."), { status: 503 });
    const grant = this.#grants.get(grantId);
    if (!grant) throw Object.assign(new Error("This automation has no personal LiteLLM grant. Its owner must explicitly enable it again."), { status: 409 });
    return { ...grant };
  }

  assertCanIssue(purpose: AutomationGrantPurpose, automationId: string, principal: AutomationGrantPrincipal): void {
    if (this.#unreadable) throw Object.assign(new Error("Personal automation grants could not be read; repair the grant store before use."), { status: 503 });
    const parsed = principalSchema.safeParse(principal);
    if (!parsed.success) throw Object.assign(new Error("A verified Entra identity is required for a personal automation grant."), { status: 403 });
    let issuer: URL;
    try { issuer = new URL(parsed.data.issuer); } catch { throw Object.assign(new Error("A verified Entra identity is required for a personal automation grant."), { status: 403 }); }
    if (issuer.protocol !== "https:" || issuer.username || issuer.password || issuer.search || issuer.hash) {
      throw Object.assign(new Error("A verified Entra identity is required for a personal automation grant."), { status: 403 });
    }
    const previous = this.#grants.get(automationGrantId(purpose, automationId));
    if (previous && previous.person !== parsed.data.person) {
      throw Object.assign(new Error("Only the automation grant owner can re-enable this personal credential grant."), { status: 403 });
    }
  }

  issue(purpose: AutomationGrantPurpose, automationId: string, principal: AutomationGrantPrincipal, verifiedEmails: readonly string[] = []): PersonalAutomationGrant {
    this.assertCanIssue(purpose, automationId, principal);
    const parsed = principalSchema.parse(principal);
    for (const email of new Set(verifiedEmails)) this.rememberIdentity(email, parsed);
    const grantId = automationGrantId(purpose, automationId);
    const previous = this.#grants.get(grantId);
    const now = this.#now();
    const grant: PersonalAutomationGrant = {
      ...parsed, grantId, automationId, purpose,
      createdAt: previous?.createdAt ?? now, updatedAt: now,
    };
    this.#grants.set(grantId, grant);
    try { this.#save(); } catch (error) {
      if (previous) this.#grants.set(grantId, previous); else this.#grants.delete(grantId);
      throw error;
    }
    return { ...grant };
  }

  rememberIdentity(email: string, principal: AutomationGrantPrincipal): void {
    if (this.#identitiesUnreadable) throw Object.assign(new Error("Verified personal automation identities could not be read; repair the identity store before granting automation."), { status: 503 });
    const address = z.string().email().max(254).parse(email.trim().toLowerCase());
    const parsed = principalSchema.parse(principal);
    const key = `${address}\0${parsed.person}`;
    const previous = this.#identities.get(key);
    if (previous && JSON.stringify({ ...previous, createdAt: 0, updatedAt: 0 }) !== JSON.stringify({ ...parsed, email: address, createdAt: 0, updatedAt: 0 })) {
      throw Object.assign(new Error("A conflicting verified identity is already bound to this email address."), { status: 409 });
    }
    const now = this.#now();
    const identity: VerifiedAutomationIdentity = { ...parsed, email: address, createdAt: previous?.createdAt ?? now, updatedAt: now };
    this.#identities.set(key, identity);
    try { this.#saveIdentities(); } catch (error) {
      if (previous) this.#identities.set(key, previous); else this.#identities.delete(key);
      throw error;
    }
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

  #saveIdentities(): void {
    mkdirSync(dirname(this.#identityFile), { recursive: true });
    const identities = [...this.#identities.values()].map((identity) => ({ ...identity }));
    writeFileAtomic(this.#identityFile, `${JSON.stringify({ version: 1, identities }, null, 2)}\n`, { mode: 0o600 });
  }
}
