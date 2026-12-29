// Tests only: a licence that allows `tenants`, signed with a throwaway Ed25519 pair, and a stand-in enterprise layer that
// verifies it with the repository's real enterprise/server/license.ts against that pair's public half alone and answers
// with the real layer's allowedTenants. For launchVerificationServer's `enterprise` option; never a real signing key.
// No static import of enterprise/: core still typechecks with the folder deleted.
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const ENTERPRISE = join(import.meta.dirname, "..", "..", "enterprise", "server");

export function tenantLicence(tenants: number, expires: string | null = null): { dir: string; licenseKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const x = String(publicKey.export({ format: "jwk" }).x);
  const claims = { v: 1, customer: "Fixture", features: [], issued: "2026-01-01", expires, tenants };
  const part = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const signature = sign(null, Buffer.from(part, "utf8"), createPrivateKey(privateKey.export({ format: "pem", type: "pkcs8" })));
  const dir = mkdtempSync(join(tmpdir(), "omb-tenant-licence-"));
  mkdirSync(join(dir, "server"));
  const real = (file: string) => JSON.stringify(pathToFileURL(join(ENTERPRISE, file)).href);
  writeFileSync(join(dir, "server", "index.js"), [
    `import { verifyLicenseKey } from ${real("license.ts")};`,
    `export { allowedTenants } from ${real("index.ts")};`,
    "export function register({ licenseKey }) {",
    `  const claims = verifyLicenseKey(licenseKey, { publicKeys: [${JSON.stringify(x)}] });`,
    "  return { customer: claims.customer, features: claims.features, expiresAt: claims.expires, issued: claims.issued,",
    "    ...(claims.tenants === undefined ? {} : { tenants: claims.tenants }) };",
    "}",
    "",
  ].join("\n"));
  return { dir, licenseKey: `omb1.${part}.${signature.toString("base64url")}` };
}
