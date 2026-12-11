import { createHash, createPrivateKey, createPublicKey, X509Certificate, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const userSchema = z.object({
  issuer: z.string(),
  tid: z.string(),
  oid: z.string(),
  email: z.string(),
  role: z.enum(["admin", "member"]),
}).strict();
const rosterSchema = z.object({ version: z.literal(1), users: z.array(userSchema).min(1) }).strict();

export type EntraRole = "admin" | "member";
export interface EntraUser {
  issuer: string;
  tid: string;
  oid: string;
  email: string;
  role: EntraRole;
}
export interface EntraRoster {
  users: EntraUser[];
  byIdentity(issuer: string, tid: string, oid: string): EntraUser | null;
}
export interface EntraOidcConfig {
  enabled: true;
  issuer: string;
  tenantId: string;
  clientId: string;
  publicOrigin: string;
  callbackUrl: string;
  privateKey: KeyObject;
  certificate: X509Certificate;
  x5t: string;
  usersFile: string;
  roster: EntraRoster;
}

function configurationError(message: string): Error {
  return new Error(`Entra OIDC configuration: ${message}`);
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw configurationError(`${name} is required`);
  return value;
}

function uuid(value: string, name: string): string {
  if (!UUID.test(value)) throw configurationError(`${name} must be a UUID`);
  return value.toLowerCase();
}

function publicOrigin(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw configurationError("OMB_PUBLIC_URL must be an exact HTTPS origin"); }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash || url.origin !== value.replace(/\/$/, "")) {
    throw configurationError("OMB_PUBLIC_URL must be an exact HTTPS origin without a path, query or fragment");
  }
  return url.origin;
}

function issuerFor(value: string, tenantId: string): string {
  const expected = `https://login.microsoftonline.com/${tenantId}/v2.0`;
  if (value !== expected) throw configurationError("OMB_ENTRA_OIDC_ISSUER must exactly match the configured tenant");
  return value;
}

function keyMatchesCertificate(privateKey: KeyObject, certificate: X509Certificate): boolean {
  if (privateKey.asymmetricKeyType !== "rsa" || certificate.publicKey.asymmetricKeyType !== "rsa") return false;
  const privatePublic = createPublicKey(privateKey).export({ type: "spki", format: "der" });
  const certificatePublic = certificate.publicKey.export({ type: "spki", format: "der" });
  return privatePublic.equals(certificatePublic);
}

export function readEntraCredentials(privateKeyFile: string, certificateFile: string, now = Date.now()): { privateKey: KeyObject; certificate: X509Certificate; x5t: string } {
  let privateKey: KeyObject;
  let certificate: X509Certificate;
  try {
    privateKey = createPrivateKey(readFileSync(privateKeyFile));
    certificate = new X509Certificate(readFileSync(certificateFile));
  } catch {
    throw configurationError("the client private key or X.509 certificate is missing or malformed");
  }
  if (!keyMatchesCertificate(privateKey, certificate)) throw configurationError("the client private key and certificate do not match or are not RSA");
  const validFrom = Date.parse(certificate.validFrom), validTo = Date.parse(certificate.validTo);
  if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) || now < validFrom || now >= validTo) {
    throw configurationError("the client certificate is not currently valid");
  }
  return { privateKey, certificate, x5t: createHash("sha1").update(certificate.raw).digest("base64url") };
}

export function readEntraRoster(file: string, expected?: { issuer: string; tenantId: string }): EntraRoster {
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(file, "utf8")); } catch { throw configurationError("OMB_ENTRA_OIDC_USERS_FILE is missing or is not valid JSON"); }
  const result = rosterSchema.safeParse(parsed);
  if (!result.success) throw configurationError("users.json does not match the strict version 1 schema");
  const identities = new Set<string>(), emails = new Set<string>();
  let admins = 0;
  for (const user of result.data.users) {
    const tid = uuid(user.tid, "users.json tid"), oid = uuid(user.oid, "users.json oid");
    const email = user.email.trim().toLowerCase();
    if (!EMAIL.test(email) || email.length > 320) throw configurationError("users.json contains an invalid email");
    if (user.tid !== tid || user.oid !== oid || user.email !== email) throw configurationError("users.json UUIDs and emails must be normalized");
    if (expected && (user.issuer !== expected.issuer || tid !== expected.tenantId)) throw configurationError("users.json contains another issuer or tenant");
    issuerFor(user.issuer, tid);
    const identity = `${user.issuer}\0${tid}\0${oid}`;
    if (identities.has(identity)) throw configurationError("users.json contains a duplicate identity");
    if (emails.has(email)) throw configurationError("users.json contains a duplicate email");
    identities.add(identity); emails.add(email);
    if (user.role === "admin") admins += 1;
  }
  if (!admins) throw configurationError("users.json must contain at least one admin");
  const users = result.data.users;
  return { users, byIdentity: (issuer, tid, oid) => users.find(user => user.issuer === issuer && user.tid === tid && user.oid === oid) ?? null };
}

export function loadEntraOidcConfig(env: NodeJS.ProcessEnv = process.env, now = Date.now()): EntraOidcConfig | null {
  const enabled = env.OMB_ENTRA_OIDC_ENABLED?.trim().toLowerCase() ?? "false";
  if (enabled === "false" || enabled === "0" || enabled === "") return null;
  if (enabled !== "true") throw configurationError("OMB_ENTRA_OIDC_ENABLED must be true or false");
  if (env.OMB_EMAIL_OTP_ENABLED?.trim().toLowerCase() !== "false") throw configurationError("OMB_EMAIL_OTP_ENABLED=false is required when Entra OIDC is enabled");
  const tenantId = uuid(required(env, "OMB_ENTRA_OIDC_TENANT_ID"), "OMB_ENTRA_OIDC_TENANT_ID");
  const clientId = uuid(required(env, "OMB_ENTRA_OIDC_CLIENT_ID"), "OMB_ENTRA_OIDC_CLIENT_ID");
  const issuer = issuerFor(required(env, "OMB_ENTRA_OIDC_ISSUER"), tenantId);
  const origin = publicOrigin(required(env, "OMB_PUBLIC_URL"));
  const usersFile = required(env, "OMB_ENTRA_OIDC_USERS_FILE");
  const credentials = readEntraCredentials(required(env, "OMB_ENTRA_OIDC_CLIENT_PRIVATE_KEY_FILE"), required(env, "OMB_ENTRA_OIDC_CLIENT_CERTIFICATE_FILE"), now);
  return { enabled: true, issuer, tenantId, clientId, publicOrigin: origin, callbackUrl: `${origin}/api/auth/entra/callback`, usersFile, roster: readEntraRoster(usersFile, { issuer, tenantId }), ...credentials };
}

export function emailOtpEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMB_EMAIL_OTP_ENABLED?.trim().toLowerCase() !== "false";
}
