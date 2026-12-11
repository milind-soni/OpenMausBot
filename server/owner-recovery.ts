import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { appendAdminAction, appendAdminActionDurable } from "./admin-activity.ts";
import { writeFileAtomic } from "./atomic.ts";
import { acquireDataDirLease, type DataDirLease } from "./data-dir-lease.ts";
import { readEntraRoster, type EntraUser } from "./entra-oidc-config.ts";
import { formatPairingCode, generatePairingCode, normalizePairingCode, PAIRING_CODE_TTL_MS, type SessionRegistry } from "./sessions.ts";

const grantSchema = z.object({
  version: z.literal(1), codeHash: z.string().regex(/^[a-f0-9]{64}$/), issuer: z.string(), tid: z.string().uuid(), oid: z.string().uuid(),
  email: z.string().email(), createdAt: z.number().int(), expiresAt: z.number().int(),
}).strict();
type Grant = z.infer<typeof grantSchema>;
const consumedGrants = new Map<string, Grant>();

export interface OwnerRecoveryCreation {
  url: string;
  expiresAt: number;
  user: EntraUser;
}

function recoveryFile(dataDir: string): string {
  return join(dataDir, "owner-recovery.json");
}
function hash(code: string): string {
  return createHash("sha256").update(normalizePairingCode(code)).digest("hex");
}
function sameHash(left: string, right: string): boolean {
  const a = Buffer.from(left, "hex"), b = Buffer.from(right, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}
function target(user: { issuer: string; tid: string; oid: string; email: string }): { kind: string; id: string; name: string } {
  return { kind: "entra-identity", id: `${user.issuer}|${user.tid}|${user.oid}`, name: user.email };
}
function publicOrigin(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.origin !== value.replace(/\/$/, "") || url.username || url.password || url.search || url.hash) throw new Error("OMB_PUBLIC_URL must be an exact HTTPS origin");
  return url.origin;
}

export async function createOwnerRecovery(options: {
  dataDir: string;
  objectId: string;
  usersFile?: string;
  publicUrl?: string;
  now?: () => number;
  acquireLease?: (dataDir: string) => DataDirLease;
}): Promise<OwnerRecoveryCreation> {
  const usersFile = options.usersFile ?? process.env.OMB_ENTRA_OIDC_USERS_FILE;
  if (!usersFile) throw new Error("OMB_ENTRA_OIDC_USERS_FILE is required");
  const origin = publicOrigin(options.publicUrl ?? process.env.OMB_PUBLIC_URL ?? "");
  const matches = readEntraRoster(usersFile).users.filter(user => user.oid === options.objectId.toLowerCase());
  if (matches.length !== 1 || matches[0]!.role !== "admin") throw new Error("Recovery requires exactly one existing mapped admin with this object id");
  const user = matches[0]!;
  const lease = (options.acquireLease ?? acquireDataDirLease)(options.dataDir);
  try {
    const now = (options.now ?? Date.now)();
    const code = generatePairingCode();
    const grant: Grant = { version: 1, codeHash: hash(code), issuer: user.issuer, tid: user.tid, oid: user.oid, email: user.email, createdAt: now, expiresAt: now + PAIRING_CODE_TTL_MS };
    writeFileAtomic(recoveryFile(options.dataDir), JSON.stringify(grant, null, 2) + "\n", { mode: 0o600 });
    try {
      await appendAdminActionDurable(options.dataDir, { category: "session", action: "session.recovery_create", target: target(user), after: { outcome: "created", expiresAt: grant.expiresAt }, actor: { kind: "cli" } });
    } catch (error) {
      unlinkSync(recoveryFile(options.dataDir));
      throw error;
    }
    return { url: `${origin}/pair#code=${formatPairingCode(code)}`, expiresAt: grant.expiresAt, user };
  } finally {
    lease.release();
  }
}

export type RecoveryRedemption = ReturnType<SessionRegistry["issueEntra"]> & { ok: true };

export function redeemOwnerRecovery(options: {
  dataDir: string;
  code: string;
  browser: boolean;
  cookie: boolean;
  label: string;
  source: string;
  requestId: string;
  now?: () => number;
  sessions: Pick<SessionRegistry, "pairingAttemptAllowed" | "notePairingFailure" | "clearPairingFailures" | "issueEntra">;
  roster: (identity: { issuer: string; tenantId: string; objectId: string }) => EntraUser | null;
}): RecoveryRedemption | null {
  if (!options.browser || !options.cookie) return null;
  const allowed = options.sessions.pairingAttemptAllowed(options.source);
  if (!allowed.ok) throw Object.assign(new Error("Too many pairing attempts"), { status: 429, retryAfterMs: allowed.retryAfterMs });
  const file = recoveryFile(options.dataDir);
  if (!existsSync(file)) {
    const consumed = consumedGrants.get(options.dataDir);
    if (consumed && sameHash(consumed.codeHash, hash(options.code))) appendAdminAction(options.dataDir, { category: "session", action: "session.recovery_redeem", target: target(consumed), after: { requestId: options.requestId, outcome: "replay" }, actor: { kind: "worker" } });
    return null;
  }
  let grant: Grant;
  try {
    const parsed = grantSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    if (!parsed.success) throw new Error("invalid");
    grant = parsed.data;
  } catch {
    options.sessions.notePairingFailure(options.source);
    appendAdminAction(options.dataDir, { category: "session", action: "session.recovery_redeem", after: { requestId: options.requestId, outcome: "invalid_grant" }, actor: { kind: "worker" } });
    return null;
  }
  const now = (options.now ?? Date.now)();
  if (grant.expiresAt <= now) {
    unlinkSync(file);
    appendAdminAction(options.dataDir, { category: "session", action: "session.recovery_expired", target: target(grant), after: { requestId: options.requestId, outcome: "expired" }, actor: { kind: "worker" } });
    return null;
  }
  if (!sameHash(grant.codeHash, hash(options.code))) {
    options.sessions.notePairingFailure(options.source);
    appendAdminAction(options.dataDir, { category: "session", action: "session.recovery_redeem", target: target(grant), after: { requestId: options.requestId, outcome: "wrong_code" }, actor: { kind: "worker" } });
    return null;
  }
  const user = options.roster({ issuer: grant.issuer, tenantId: grant.tid, objectId: grant.oid });
  if (!user || user.role !== "admin" || user.email !== grant.email) {
    options.sessions.notePairingFailure(options.source);
    appendAdminAction(options.dataDir, { category: "session", action: "session.recovery_redeem", target: target(grant), after: { requestId: options.requestId, outcome: "roster_refused" }, actor: { kind: "worker" } });
    return null;
  }
  unlinkSync(file);
  consumedGrants.set(options.dataDir, grant);
  const issued = options.sessions.issueEntra({ label: options.label, issuer: user.issuer, tenantId: user.tid, objectId: user.oid, email: user.email, role: user.role, authMethod: "owner-recovery" });
  options.sessions.clearPairingFailures(options.source);
  appendAdminAction(options.dataDir, { category: "session", action: "session.recovery_redeem", target: target(user), after: { requestId: options.requestId, outcome: "success" }, actor: { kind: "session", sessionId: issued.session.id, label: issued.session.label, email: user.email } });
  return { ok: true, ...issued };
}
