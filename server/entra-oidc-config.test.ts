import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadEntraOidcConfig, readEntraCredentials } from "./entra-oidc-config.ts";
import { certificateFixture, TEST_CLIENT, TEST_ISSUER, TEST_TENANT } from "./testing/entra-test-fixtures.ts";

const dirs: string[] = [];
function dir(): string { const value = mkdtempSync(join(tmpdir(), "omb-entra-config-")); dirs.push(value); return value; }
afterEach(() => { for (const value of dirs.splice(0)) rmSync(value, { recursive: true, force: true }); });

function environment(dir: string): NodeJS.ProcessEnv {
  const cert = certificateFixture(dir);
  return {
    OMB_ENTRA_OIDC_ENABLED: "true", OMB_ENTRA_OIDC_ISSUER: TEST_ISSUER, OMB_ENTRA_OIDC_TENANT_ID: TEST_TENANT,
    OMB_ENTRA_OIDC_CLIENT_ID: TEST_CLIENT, OMB_PUBLIC_URL: "https://app.example.com",
    OMB_ENTRA_OIDC_CLIENT_PRIVATE_KEY_FILE: cert.keyFile, OMB_ENTRA_OIDC_CLIENT_CERTIFICATE_FILE: cert.certFile,
    OMB_EMAIL_OTP_ENABLED: "false",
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
