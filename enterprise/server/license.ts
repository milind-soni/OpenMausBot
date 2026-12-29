// License keys: signed entitlement claims.
//
// A key is `omb1.<claims>.<signature>`: base64url JSON claims, Ed25519-signed
// by an OpenMausBot signing key. The public keys are baked in below, so one
// build serves every customer — the key, not the code, decides the feature
// set. Verification is offline. A licence that carries a `refresh` address is
// renewed from there (renewal.ts); nothing else phones home.
import { createPrivateKey, createPublicKey, sign, verify, type JsonWebKeyInput } from "node:crypto";
import { z } from "zod";

/** Ed25519 public keys (JWK `x`), oldest first. A key verifies when any entry signed it.
 *
 * Adding a signing key:
 *   1. Whoever holds the new private key runs `node enterprise/scripts/issue-license.mjs keygen --out <path>`.
 *      It writes the private half to <path> (mode 0600) and prints only the public half.
 *   2. Append that public half as a new last line below, with a comment saying who signs with it.
 *   3. Ship a release. Servers older than that release do not trust the new key yet, so keep issuing
 *      with the old key until the servers that need the new one are updated.
 *
 * Never edit or remove an entry while a key signed with it is still in the field. Private keys stay
 * outside the repo. */
export const LICENSE_PUBLIC_KEYS: readonly string[] = [
  // Hand-issued enterprise keys.
  "6CHdwwJzxKJFimRkC79eQ5FR__bX2WaU2BBGNGPQTQU",
  // Server plan licences, signed by the Cloud Admin (from December 2026).
  "WTqCAKqMs_Uu7TvFNuXqVSpisPpSHUjlv0GvufIzhP8",
];

/** The claims a licence may carry. An issuer (the cloud Admin's included) must validate with exactly this schema before
 * signing, e.g. through `validateClaims`: a new server refuses the WHOLE licence when an optional claim is malformed (a
 * `seats` of 0 or 2.5, an empty `plan`), it does not just drop that claim. */
export const claimsSchema = z.object({
  v: z.literal(1),
  /** Who the license was issued to; shown in the UI and the startup log. */
  customer: z.string().min(1),
  /** Entitlement ids, e.g. whitelabel, sso, admin, budgets. Unknown ids are carried, not rejected. */
  features: z.array(z.string().min(1)),
  /** ISO date (YYYY-MM-DD) the key was issued. */
  issued: z.iso.date("issued must be a YYYY-MM-DD date"),
  /** ISO date (YYYY-MM-DD) the key stops working, or null for perpetual. */
  expires: z.iso.date("expires must be a YYYY-MM-DD date").nullable(),
  // Optional, added later in the same `v: 1` format. A server without them ignores them (unknown claims are dropped,
  // never refused), and a key without them still verifies here, so old servers and old keys keep working.
  /** How many people may sign in before new invites stop (soft: nobody is locked out). */
  seats: z.number().int().positive().optional(),
  /** The plan the key was sold under, e.g. "business-server". */
  plan: z.string().min(1).optional(),
  /** The subscription the key renews with. */
  sub: z.string().min(1).optional(),
  /** The server the key was issued for. Carried; not checked yet (server/enterprise.ts, licenseServerRefusal). */
  server: z.string().min(1).optional(),
  /** When the key was issued, in epoch milliseconds: orders two keys issued the same day, so a seat change made today
   * cannot be undone by putting back this morning's key. */
  iat: z.number().int().nonnegative().optional(),
  /** How many tenants may have an embedded platform installation on the server (more bots for a tenant already there are
   * always allowed). Unlike the claims above, a malformed value does not refuse the licence: anything but a whole number
   * of at least 1 reads as absent, and a licence without it allows one tenant, as no licence does. */
  tenants: z.number().int().positive().optional().catch(undefined),
  /** How many days after `expires` the licensed features keep working, 0 to 14. Core applies it only where automatic renewal
   * runs and has been heard from (server/enterprise.ts, graceDaysInForce); elsewhere the grace stays 14 days. A malformed value
   * reads as absent, which never shortens the grace. */
  graceDays: z.number().int().min(0).max(14).optional().catch(undefined),
  /** Where this server may ask for the subscription's newest licence (renewal.ts): an https address. A malformed value reads as
   * absent, and then nothing is ever asked. */
  refresh: z.string().max(512).refine(isRefreshUrl).optional().catch(undefined),
});

/** An https URL written as the URL parser writes it, with no user, password or fragment: what `refresh` may hold. */
export function isRefreshUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash && url.href === value;
  } catch { return false; }
}

export type LicenseClaims = z.infer<typeof claimsSchema>;

/** What an issuer signs: the claims above, with `tenants`, `graceDays` and `refresh` checked strictly instead of dropped. */
const issuedSchema = claimsSchema.extend({
  tenants: z.number().int().positive().optional(),
  graceDays: z.number().int().min(0).max(14).optional(),
  refresh: z.string().max(512).refine(isRefreshUrl, "refresh must be an https URL").optional(),
});

/** Whether a key carries a `tenants` claim that is read as absent because it is malformed, so the operator can be told.
 * For a key verifyLicenseKey accepted. */
export function tenantsClaimMalformed(key: string): boolean {
  try {
    const raw: unknown = JSON.parse(Buffer.from(key.trim().split(".")[1] ?? "", "base64url").toString("utf8"));
    const value: unknown = raw && typeof raw === "object" ? Reflect.get(raw, "tenants") : undefined;
    return value !== undefined && !issuedSchema.shape.tenants.safeParse(value).success;
  } catch { return false; }
}

/** The claims as a server will read them, or an error naming the first problem: what an issuer checks before it signs. */
export function validateClaims(claims: unknown): LicenseClaims {
  const result = issuedSchema.safeParse(claims);
  if (!result.success) throw new Error(`licence claims are malformed (${result.error.issues[0]?.path.join(".") || "claims"}: ${result.error.issues[0]?.message ?? "invalid"})`);
  return result.data;
}

const PREFIX = "omb1";

function publicKeyFromX(x: string) {
  return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" });
}

/** Verify a key and return its claims. Every failure names what to do next. */
export function verifyLicenseKey(
  key: string,
  options: { publicKeys?: readonly string[]; now?: Date } = {},
): LicenseClaims {
  const parts = key.trim().split(".");
  if (parts.length !== 3 || parts[0] !== PREFIX || !parts[1] || !parts[2]) {
    throw new Error(`OMB_LICENSE_KEY is not an OpenMausBot license key (expected "${PREFIX}.<claims>.<signature>")`);
  }
  const [, claimsPart, signaturePart] = parts;
  const signature = Buffer.from(signaturePart, "base64url");
  const signed = Buffer.from(claimsPart, "utf8");
  const trusted = (options.publicKeys ?? LICENSE_PUBLIC_KEYS).some((x) =>
    verify(null, signed, publicKeyFromX(x), signature),
  );
  if (!trusted) {
    throw new Error(
      "OMB_LICENSE_KEY signature does not match any OpenMausBot signing key: the key was altered, or it was issued for a different build",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(claimsPart, "base64url").toString("utf8"));
  } catch {
    throw new Error("OMB_LICENSE_KEY claims are not JSON; ask for the key to be reissued");
  }
  const result = claimsSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`OMB_LICENSE_KEY claims are malformed (${result.error.issues[0]?.message ?? "invalid"}); ask for the key to be reissued`);
  }
  const claims = result.data;
  if (claims.expires !== null) {
    const expires = new Date(claims.expires);
    if ((options.now ?? new Date()) >= expires) {
      throw new Error(`OMB_LICENSE_KEY expired on ${claims.expires}; renew it to keep enterprise features`);
    }
  }
  return claims;
}

/** Issue a key; the private JWK never enters the repo. */
export function issueLicenseKey(claims: LicenseClaims, privateJwk: JsonWebKeyInput["key"]): string {
  const claimsPart = Buffer.from(JSON.stringify(issuedSchema.parse(claims)), "utf8").toString("base64url");
  const signature = sign(null, Buffer.from(claimsPart, "utf8"), createPrivateKey({ key: privateJwk, format: "jwk" }));
  return `${PREFIX}.${claimsPart}.${signature.toString("base64url")}`;
}
