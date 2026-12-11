import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK } from "jose";
import { readEntraCredentials, readEntraRoster, type EntraOidcConfig } from "../entra-oidc-config.ts";

export const TEST_TENANT = "11111111-1111-4111-8111-111111111111";
export const TEST_CLIENT = "22222222-2222-4222-8222-222222222222";
export const TEST_ADMIN_OID = "33333333-3333-4333-8333-333333333333";
export const TEST_MEMBER_OID = "44444444-4444-4444-8444-444444444444";
export const TEST_ISSUER = `https://login.microsoftonline.com/${TEST_TENANT}/v2.0`;

export function certificateFixture(parent = mkdtempSync(join(tmpdir(), "omb-entra-cert-")), days = "1"): { dir: string; keyFile: string; certFile: string } {
  const dir = join(parent, `cert-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir);
  const keyFile = join(dir, "client-key.pem"), certFile = join(dir, "client-cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyFile, "-out", certFile, "-days", days, "-subj", "/CN=OpenMausBot fake Entra test"], { stdio: "ignore" });
  return { dir, keyFile, certFile };
}

export function rosterFixture(dir: string, users?: unknown[]): string {
  const file = join(dir, "users.json");
  writeFileSync(file, JSON.stringify({ version: 1, users: users ?? [
    { issuer: TEST_ISSUER, tid: TEST_TENANT, oid: TEST_ADMIN_OID, email: "owner@example.com", role: "admin" },
    { issuer: TEST_ISSUER, tid: TEST_TENANT, oid: TEST_MEMBER_OID, email: "member@example.com", role: "member" },
  ] }));
  return file;
}

export function entraConfigFixture(dir: string): EntraOidcConfig {
  const certificate = certificateFixture(dir);
  const usersFile = rosterFixture(dir);
  return {
    enabled: true, issuer: TEST_ISSUER, tenantId: TEST_TENANT, clientId: TEST_CLIENT,
    publicOrigin: "https://app.example.com", callbackUrl: "https://app.example.com/api/auth/entra/callback",
    usersFile, roster: readEntraRoster(usersFile, { issuer: TEST_ISSUER, tenantId: TEST_TENANT }),
    ...readEntraCredentials(certificate.keyFile, certificate.certFile),
  };
}

export async function rsaJwk(kid = "test-key") {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { privateKey, publicKey, jwk: { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" } };
}
