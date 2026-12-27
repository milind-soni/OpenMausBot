import { createPrivateKey, sign } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

// A throwaway signing pair stands in for the baked-in public key, so the real
// verification (format, signature, expiry) runs against keys the test issues.
const testKey = await vi.hoisted(async () => {
  const { generateKeyPairSync } = await import("node:crypto");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { x: String(publicKey.export({ format: "jwk" }).x), privateJwk: privateKey.export({ format: "jwk" }) };
});
vi.mock("./license.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("./license.ts")>();
  return {
    ...real,
    verifyLicenseKey: (key: string, options: { now?: Date } = {}) => real.verifyLicenseKey(key, { ...options, publicKeys: [testKey.x] }),
  };
});

import { register } from "./index.ts";
import { issueLicenseKey } from "./license.ts";

const key = issueLicenseKey(
  { v: 1, customer: "Acme", features: ["budgets"], issued: "2026-01-01", expires: "2027-01-01" },
  testKey.privateJwk,
);
const at = (iso: string) => new Date(iso).getTime();

describe("register() grace period", () => {
  it("keeps a key that lapsed less than the grace period ago, with its real expiry", () => {
    expect(register({ licenseKey: key, graceDays: 14, now: at("2027-01-03T12:00:00Z") })).toEqual({
      customer: "Acme", features: ["budgets"], expiresAt: "2027-01-01", issued: "2026-01-01",
    });
    expect(register({ licenseKey: key, graceDays: 14, now: at("2027-01-14T23:59:59.999Z") })?.customer).toBe("Acme");
  });

  it("refuses the key once the grace period is over, and without one at the expiry instant", () => {
    expect(() => register({ licenseKey: key, graceDays: 14, now: at("2027-01-15T00:00:00Z") })).toThrow(/expired on 2027-01-01; renew it/);
    expect(() => register({ licenseKey: key, now: at("2027-01-01T00:00:00Z") })).toThrow(/expired on 2027-01-01/);
    expect(register({ licenseKey: key, now: at("2026-12-31T23:59:59Z") })?.expiresAt).toBe("2027-01-01");
  });

  it("reads a long-expired key as of 1970, for core to tell a renewed licence's predecessor from a broken file; never a forged one", () => {
    expect(register({ licenseKey: key, graceDays: 0, now: 0 })).toMatchObject({ customer: "Acme", issued: "2026-01-01" });
    expect(() => register({ licenseKey: `${key.slice(0, -8)}AAAAAAAA`, graceDays: 0, now: 0 })).toThrow(/signature does not match/);
  });

  it("clamps an oversized grace instead of trusting it", () => {
    expect(() => register({ licenseKey: key, graceDays: 1_000, now: at("2027-01-20T00:00:00Z") })).toThrow(/expired/);
    expect(() => register({ licenseKey: key, graceDays: Number.NaN, now: at("2027-01-02T00:00:00Z") })).toThrow(/expired/);
  });
});

describe("register() and the subscription claims", () => {
  it("hands seats, plan, sub, server and iat to core when the key carries them, the issue date always", () => {
    const subscription = issueLicenseKey(
      { v: 1, customer: "Acme", features: ["admin"], issued: "2026-11-27", expires: "2026-12-30", seats: 20, plan: "business-server", sub: "sub_1", server: "srv_1", iat: 1_795_000_000_000 },
      testKey.privateJwk,
    );
    expect(register({ licenseKey: subscription, now: at("2026-12-01T00:00:00Z") })).toEqual({
      customer: "Acme", features: ["admin"], expiresAt: "2026-12-30", seats: 20, plan: "business-server", sub: "sub_1", server: "srv_1",
      issued: "2026-11-27", iat: 1_795_000_000_000,
    });
    expect(Object.keys(register({ licenseKey: key, now: at("2026-06-01T00:00:00Z") })!)).toEqual(["customer", "features", "expiresAt", "issued"]);
  });
});

describe("register() and the tenants claim", () => {
  it("hands tenants to core, and a malformed one as a warning instead", () => {
    const withTenants = issueLicenseKey({ v: 1, customer: "Acme", features: [], issued: "2026-11-27", expires: "2026-12-30", tenants: 25 }, testKey.privateJwk);
    expect(register({ licenseKey: withTenants, now: at("2026-12-01T00:00:00Z") })).toMatchObject({ tenants: 25 });
    expect(register({ licenseKey: withTenants, now: at("2026-12-01T00:00:00Z") })).not.toHaveProperty("warning");
    const part = Buffer.from(JSON.stringify({ v: 1, customer: "Acme", features: [], issued: "2026-11-27", expires: "2026-12-30", tenants: 0 })).toString("base64url");
    const bad = `omb1.${part}.${sign(null, Buffer.from(part), createPrivateKey({ key: testKey.privateJwk, format: "jwk" })).toString("base64url")}`;
    const registered = register({ licenseKey: bad, now: at("2026-12-01T00:00:00Z") });
    expect(registered).not.toHaveProperty("tenants");
    expect(registered?.warning).toBe("the licence's tenants claim is not a whole number of at least 1, so it allows one tenant; ask for the key to be reissued");
  });
});
