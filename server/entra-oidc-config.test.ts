import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadEntraOidcConfig, readEntraCredentials, readEntraRoster } from "./entra-oidc-config.ts";
import { certificateFixture, rosterFixture, TEST_ADMIN_OID, TEST_CLIENT, TEST_ISSUER, TEST_MEMBER_OID, TEST_TENANT } from "./testing/entra-test-fixtures.ts";

const dirs: string[] = [];
function dir(): string { const value = mkdtempSync(join(tmpdir(), "omb-entra-config-")); dirs.push(value); return value; }
afterEach(() => { for (const value of dirs.splice(0)) rmSync(value, { recursive: true, force: true }); });

function environment(dir: string): NodeJS.ProcessEnv {
  const cert = certificateFixture(dir);
  return {
    OMB_ENTRA_OIDC_ENABLED: "true", OMB_ENTRA_OIDC_ISSUER: TEST_ISSUER, OMB_ENTRA_OIDC_TENANT_ID: TEST_TENANT,
    OMB_ENTRA_OIDC_CLIENT_ID: TEST_CLIENT, OMB_PUBLIC_URL: "https://app.example.com",
    OMB_ENTRA_OIDC_CLIENT_PRIVATE_KEY_FILE: cert.keyFile, OMB_ENTRA_OIDC_CLIENT_CERTIFICATE_FILE: cert.certFile,
    OMB_ENTRA_OIDC_USERS_FILE: rosterFixture(dir), OMB_EMAIL_OTP_ENABLED: "false",
  };
}

describe("Entra environment and credential loading", () => {
  it("is disabled by default and derives only the fixed callback", () => {
    expect(loadEntraOidcConfig({})).toBeNull();
    const config = loadEntraOidcConfig(environment(dir()));
    expect(config).toMatchObject({ issuer: TEST_ISSUER, tenantId: TEST_TENANT, clientId: TEST_CLIENT, callbackUrl: "https://app.example.com/api/auth/entra/callback" });
    expect(config!.x5t).toMatch(/^[A-Za-z0-9_-]{27}$/);
  });

  it.each([
    ["OMB_ENTRA_OIDC_ISSUER", `${TEST_ISSUER}/`],
    ["OMB_ENTRA_OIDC_TENANT_ID", "not-a-tenant"],
    ["OMB_ENTRA_OIDC_CLIENT_ID", "not-a-client"],
    ["OMB_PUBLIC_URL", "http://app.example.com"],
    ["OMB_PUBLIC_URL", "https://app.example.com/callback"],
    ["OMB_EMAIL_OTP_ENABLED", "true"],
  ])("fails closed for %s", (name, value) => {
    const env = environment(dir()); env[name] = value;
    expect(() => loadEntraOidcConfig(env)).toThrow(/Entra OIDC configuration/);
  });

  it("requires every enabled value and never consumes an inline private key", () => {
    const env = environment(dir());
    delete env.OMB_ENTRA_OIDC_CLIENT_PRIVATE_KEY_FILE;
    env.OMB_ENTRA_OIDC_CLIENT_PRIVATE_KEY = readFileSync(env.OMB_ENTRA_OIDC_CLIENT_CERTIFICATE_FILE!, "utf8");
    expect(() => loadEntraOidcConfig(env)).toThrow(/CLIENT_PRIVATE_KEY_FILE/);
  });

  it("rejects a mismatched RSA key and certificate", () => {
    const root = dir(), first = certificateFixture(root), second = certificateFixture(root);
    expect(() => readEntraCredentials(second.keyFile, first.certFile)).toThrow(/do not match/);
  });

  it("rejects malformed and expired certificates", () => {
    const root = dir(), cert = certificateFixture(root);
    writeFileSync(cert.certFile, "not a certificate");
    expect(() => readEntraCredentials(cert.keyFile, cert.certFile)).toThrow(/missing or malformed/);
    const expired = certificateFixture(root);
    const validTo = Date.parse(new X509Certificate(readFileSync(expired.certFile)).validTo);
    expect(() => readEntraCredentials(expired.keyFile, expired.certFile, validTo + 1)).toThrow(/not currently valid/);
  });

  it("accepts a rotated matching key and certificate with a changed x5t", () => {
    const root = dir(), first = certificateFixture(root), second = certificateFixture(root);
    const a = readEntraCredentials(first.keyFile, first.certFile), b = readEntraCredentials(second.keyFile, second.certFile);
    expect(a.x5t).not.toBe(b.x5t);
  });
});

describe("strict local Entra roster", () => {
  it("maps only the exact identity and never email or profile claims", () => {
    const file = rosterFixture(dir());
    const roster = readEntraRoster(file, { issuer: TEST_ISSUER, tenantId: TEST_TENANT });
    expect(roster.byIdentity(TEST_ISSUER, TEST_TENANT, TEST_ADMIN_OID)).toMatchObject({ email: "owner@example.com", role: "admin" });
    expect(roster.byIdentity(TEST_ISSUER, TEST_TENANT, TEST_MEMBER_OID)).toMatchObject({ role: "member" });
    expect(roster.byIdentity(TEST_ISSUER, TEST_TENANT, "55555555-5555-4555-8555-555555555555")).toBeNull();
  });

  it.each([
    [{ extra: true }],
    [{ version: 2 }],
    [{ version: 1, users: [] }],
  ])("rejects malformed root %j", (value) => {
    const root = dir(), file = join(root, "users.json"); writeFileSync(file, JSON.stringify(value));
    expect(() => readEntraRoster(file)).toThrow(/strict version 1|at least one admin/);
  });

  it("rejects unknown fields, duplicate identities and duplicate normalized emails", () => {
    const root = dir();
    const admin = { issuer: TEST_ISSUER, tid: TEST_TENANT, oid: TEST_ADMIN_OID, email: "owner@example.com", role: "admin" };
    for (const users of [
      [{ ...admin, name: "Owner" }],
      [admin, { ...admin }],
      [admin, { ...admin, oid: TEST_MEMBER_OID, email: "OWNER@example.com" }],
    ]) {
      const file = join(root, `users-${Math.random()}.json`); writeFileSync(file, JSON.stringify({ version: 1, users }));
      expect(() => readEntraRoster(file)).toThrow(/Entra OIDC configuration/);
    }
  });

  it("rejects cross-tenant mappings, malformed UUIDs and a roster without an admin", () => {
    const root = dir();
    for (const users of [
      [{ issuer: TEST_ISSUER, tid: TEST_TENANT, oid: TEST_ADMIN_OID, email: "owner@example.com", role: "member" }],
      [{ issuer: TEST_ISSUER, tid: TEST_TENANT, oid: "bad", email: "owner@example.com", role: "admin" }],
      [{ issuer: TEST_ISSUER, tid: "55555555-5555-4555-8555-555555555555", oid: TEST_ADMIN_OID, email: "owner@example.com", role: "admin" }],
    ]) {
      const file = join(root, `users-${Math.random()}.json`); writeFileSync(file, JSON.stringify({ version: 1, users }));
      expect(() => readEntraRoster(file, { issuer: TEST_ISSUER, tenantId: TEST_TENANT })).toThrow(/Entra OIDC configuration/);
    }
  });
});
