import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { appendAdminAction, appendAdminActionDurable } from "./admin-activity.ts";
import { writeFileAtomic } from "./atomic.ts";
import { acquireDataDirLease, type DataDirLease } from "./data-dir-lease.ts";
import type { EntraIdentity } from "./entra-oidc-config.ts";
import { formatPairingCode, generatePairingCode, normalizePairingCode, PAIRING_CODE_TTL_MS, type SessionRegistry } from "./sessions.ts";

const grantSchema = z.object({
  version: z.literal(1), codeHash: z.string().regex(/^[a-f0-9]{64}$/), issuer: z.string(), tid: z.string().uuid(), oid: z.string().uuid(),
  email: z.string().email(), createdAt: z.number().int(), expiresAt: z.number().int(),
}).strict();
type Grant = z.infer<typeof grantSchema>;
const historySchema = z.object({ version: z.literal(1), grants: z.array(grantSchema).max(32) }).strict();
const HISTORY_LIMIT = 32;

export interface OwnerRecoveryCreation {
  url: string;
  expiresAt: number;
  user: EntraIdentity & { email: string };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function recoveryFile(dataDir: string): string {
  return join(dataDir, "owner-recovery.json");
}
function historyFile(dataDir: string): string {
  return join(dataDir, "owner-recovery-history.json");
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
  if (url.protocol !== "https:" || url.origin !== value.replace(/\/$/, "") || url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error("OMB_PUBLIC_URL must be an exact HTTPS origin");
  return url.origin;
}
function readGrant(dataDir: string): Grant | null {
  try {
    const parsed = grantSchema.safeParse(JSON.parse(readFileSync(recoveryFile(dataDir), "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
function readHistory(dataDir: string): Grant[] {
  try {
    const parsed = historySchema.safeParse(JSON.parse(readFileSync(historyFile(dataDir), "utf8")));
    return parsed.success ? parsed.data.grants : [];
  } catch {
    return [];
  }
}
function rememberGrant(dataDir: string, grant: Grant): void {
  const grants = [grant, ...readHistory(dataDir).filter(previous => previous.codeHash !== grant.codeHash)].slice(0, HISTORY_LIMIT);
  writeFileAtomic(historyFile(dataDir), JSON.stringify({ version: 1, grants }, null, 2) + "\n", { mode: 0o600 });
}
function replay(dataDir: string, code: string): Grant | null {
  const presented = hash(code);
  return readHistory(dataDir).find(grant => sameHash(grant.codeHash, presented)) ?? null;
}

export async function createOwnerRecovery(options: {
  dataDir: string;
  objectId: string;
  email: string;
  issuer?: string;
  tenantId?: string;
  publicUrl?: string;
  now?: () => number;
  acquireLease?: (dataDir: string) => DataDirLease;
}): Promise<OwnerRecoveryCreation> {
  const issuer = options.issuer ?? process.env.OMB_ENTRA_OIDC_ISSUER ?? "";
  const tid = (options.tenantId ?? process.env.OMB_ENTRA_OIDC_TENANT_ID ?? "").toLowerCase();
  const oid = options.objectId.toLowerCase();
  const email = options.email.trim().toLowerCase();
  if (!UUID.test(tid) || !UUID.test(oid)) throw new Error("Recovery requires valid Entra tenant and object IDs");
  if (issuer !== `https://login.microsoftonline.com/${tid}/v2.0`) throw new Error("OMB_ENTRA_OIDC_ISSUER must exactly match OMB_ENTRA_OIDC_TENANT_ID");
  if (!EMAIL.test(email) || email.length > 320) throw new Error("Recovery requires a valid operator-supplied profile email");
  const origin = publicOrigin(options.publicUrl ?? process.env.OMB_PUBLIC_URL ?? "");
  const user: EntraIdentity & { email: string } = { issuer, tid, oid, email, role: "admin" };
  const lease = (options.acquireLease ?? acquireDataDirLease)(options.dataDir);
  try {
    const now = (options.now ?? Date.now)();
    const previous = readGrant(options.dataDir);
    if (previous) rememberGrant(options.dataDir, previous);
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
  sessions: Pick<SessionRegistry, "pairingAttemptAllowed" | "clearPairingFailures" | "issueEntra">;
}): RecoveryRedemption | null {
  const file = recoveryFile(options.dataDir);
  const grant = readGrant(options.dataDir);
  const previous = replay(options.dataDir, options.code);
  if (!options.browser || !options.cookie) {
    const matched = grant && sameHash(grant.codeHash, hash(options.code)) ? grant : previous;
    if (matched) appendAdminAction(options.dataDir, { category: "session", action: "session.recovery_redeem", target: target(matched), after: { requestId: options.requestId, outcome: previous ? "non_browser_replay" : "non_browser" }, actor: { kind: "worker" } });
    return null;
  }
  const allowed = options.sessions.pairingAttemptAllowed(options.source);
  if (!allowed.ok) throw Object.assign(new Error("Too many pairing attempts"), { status: 429, retryAfterMs: allowed.retryAfterMs });
  if (!grant) {
    if (existsSync(file)) appendAdminAction(options.dataDir, { category: "session", action: "session.recovery_redeem", after: { requestId: options.requestId, outcome: "invalid_grant" }, actor: { kind: "worker" } });
    if (previous) appendAdminAction(options.dataDir, { category: "session", action: "session.recovery_redeem", target: target(previous), after: { requestId: options.requestId, outcome: "replay" }, actor: { kind: "worker" } });
    return null;
  }
  const now = (options.now ?? Date.now)();
  if (grant.expiresAt <= now) {
    unlinkSync(file);
    rememberGrant(options.dataDir, grant);
    appendAdminAction(options.dataDir, { category: "session", action: "session.recovery_expired", target: target(grant), after: { requestId: options.requestId, outcome: "expired" }, actor: { kind: "worker" } });
    return null;
  }
  if (!sameHash(grant.codeHash, hash(options.code))) {
    appendAdminAction(options.dataDir, { category: "session", action: "session.recovery_redeem", target: target(previous ?? grant), after: { requestId: options.requestId, outcome: previous ? "replay" : "wrong_code" }, actor: { kind: "worker" } });
    return null;
  }
  unlinkSync(file);
  rememberGrant(options.dataDir, grant);
  const user: EntraIdentity & { email: string } = { issuer: grant.issuer, tid: grant.tid, oid: grant.oid, email: grant.email, role: "admin" };
  const issued = options.sessions.issueEntra({ label: options.label, issuer: user.issuer, tenantId: user.tid, objectId: user.oid, email: user.email, role: "admin", authMethod: "owner-recovery" });
  options.sessions.clearPairingFailures(options.source);
  appendAdminAction(options.dataDir, { category: "session", action: "session.recovery_redeem", target: target(user), after: { requestId: options.requestId, outcome: "success" }, actor: { kind: "session", sessionId: issued.session.id, label: issued.session.label, email: user.email } });
  return { ok: true, ...issued };
}
