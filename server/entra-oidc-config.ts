import { createHash, createPrivateKey, createPublicKey, X509Certificate, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type EntraRole = "admin" | "member";
export interface EntraIdentity {
  issuer: string;
  tid: string;
  oid: string;
  email?: string;
  groups?: string[];
  role: EntraRole;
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

export function loadEntraOidcConfig(env: NodeJS.ProcessEnv = process.env, now = Date.now()): EntraOidcConfig | null {
  const enabled = env.OMB_ENTRA_OIDC_ENABLED?.trim().toLowerCase() ?? "false";
  if (enabled === "false" || enabled === "0" || enabled === "") return null;
  if (enabled !== "true") throw configurationError("OMB_ENTRA_OIDC_ENABLED must be true or false");
  if (env.OMB_EMAIL_OTP_ENABLED?.trim().toLowerCase() !== "false") throw configurationError("OMB_EMAIL_OTP_ENABLED=false is required when Entra OIDC is enabled");
  const tenantId = uuid(required(env, "OMB_ENTRA_OIDC_TENANT_ID"), "OMB_ENTRA_OIDC_TENANT_ID");
  const clientId = uuid(required(env, "OMB_ENTRA_OIDC_CLIENT_ID"), "OMB_ENTRA_OIDC_CLIENT_ID");
  const issuer = issuerFor(required(env, "OMB_ENTRA_OIDC_ISSUER"), tenantId);
  const origin = publicOrigin(required(env, "OMB_PUBLIC_URL"));
  const credentials = readEntraCredentials(required(env, "OMB_ENTRA_OIDC_CLIENT_PRIVATE_KEY_FILE"), required(env, "OMB_ENTRA_OIDC_CLIENT_CERTIFICATE_FILE"), now);
  return { enabled: true, issuer, tenantId, clientId, publicOrigin: origin, callbackUrl: `${origin}/api/auth/entra/callback`, ...credentials };
}

export function emailOtpEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMB_EMAIL_OTP_ENABLED?.trim().toLowerCase() !== "false";
}
