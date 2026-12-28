import { createPrivateKey, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// The real layer, loaded through core's one hook point, with a throwaway signing pair standing in for the baked-in public
// key (as register.test.ts does): the licence's `tenants` claim reaches core only through this folder.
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

import { hashBotApiKey as hash } from "../../server/bot-api.ts";
import { licensedTenants, licenseState, loadEnterpriseLayer, refreshLicense } from "../../server/enterprise.ts";
import { tenantAllowance, tenantRefusal } from "../../server/license-tenants.ts";
import { issueLicenseKey } from "./license.ts";

const LAYER = join(import.meta.dirname, "..");
const DAY = 24 * 60 * 60_000;
const day = (offset: number) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);
const dirs: string[] = [];
afterEach(async () => {
  await loadEnterpriseLayer({ dir: join(tmpdir(), "omb-enterprise-absent"), licenseKey: undefined });
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const licence = (claims: { tenants?: unknown; expires?: string | null; issued?: string; iat?: number } = {}) => issueLicenseKey({
  v: 1, customer: "Acme", features: [], issued: claims.issued ?? day(-60), expires: claims.expires === undefined ? day(30) : claims.expires,
  ...(claims.iat !== undefined ? { iat: claims.iat } : {}),
  ...(claims.tenants !== undefined ? { tenants: claims.tenants as number } : {}),
}, testKey.privateJwk);

/** Signed as is, as a careless issuer might: the server must still read it. */
const raw = (claims: object) => {
  const part = Buffer.from(JSON.stringify({ v: 1, customer: "Acme", features: [], issued: day(-60), expires: day(30), ...claims }), "utf8").toString("base64url");
  return `omb1.${part}.${sign(null, Buffer.from(part, "utf8"), createPrivateKey({ key: testKey.privateJwk, format: "jwk" })).toString("base64url")}`;
};

/** A server install: the licence in <data>/license.key. */
async function install(key: string) {
  const data = mkdtempSync(join(tmpdir(), "omb-tenants-data-"));
  dirs.push(data);
  writeFileSync(join(data, "license.key"), key);
  return loadEnterpriseLayer({ dir: LAYER, dataDir: data, licenseKey: undefined });
}

const tenants = (count: number) => new Set(Array.from({ length: count }, (_, at) => hash("tenant-" + at)));

describe("tenants a licence allows, read by the real enterprise layer", () => {
  it("allows the licence's number: 25 tenants are fine, a 26th is refused, a 26th bot for one of them is not", async () => {
    expect((await install(licence({ tenants: 25 }))).edition).toBe("enterprise");
    expect(licensedTenants()).toBe(25);
    expect(licenseState()).toMatchObject({ valid: true, tenants: 25 });
    expect(tenantRefusal(tenants(24), hash("new"))).toBeNull();
    expect(tenantRefusal(tenants(25), hash("new"))).toEqual({ error: "tenant_limit", limit: 25, used: 25 });
    expect(tenantRefusal(tenants(25), hash("tenant-3"))).toBeNull();
  });

  it("allows one tenant to a licence without the claim, or with a malformed one", async () => {
    await install(licence());
    expect(licenseState()).toMatchObject({ valid: true, tenants: null });
    expect(tenantAllowance()).toEqual({ limit: 1, licensed: false });
    expect(tenantRefusal(tenants(1), hash("new"))).toEqual({ error: "tenant_licence_required", limit: 1, used: 1 });
    for (const bad of [0, -2, 2.5, "25", 1e21]) {
      expect((await install(raw({ tenants: bad }))).edition).toBe("enterprise");
      expect(tenantAllowance(), String(bad)).toEqual({ limit: 1, licensed: false });
    }
  });

  it("tells the operator about a malformed claim: logged once, and the licence's notice", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await install(raw({ tenants: 0 }));
      const said = "the licence's tenants claim is not a whole number of at least 1, so it allows one tenant; ask for the key to be reissued";
      expect(warn.mock.calls.map(call => call[0])).toEqual([said]);
      expect(licenseState()).toMatchObject({ valid: true, tenants: null, notice: said });
      const lines: string[] = [];
      await refreshLicense(line => lines.push(line));
      await refreshLicense(line => lines.push(line));
      expect(lines).toEqual([]);
      await install(licence({ tenants: 2 }));
      expect(licenseState().notice).toBeNull();
    } finally { warn.mockRestore(); }
  });

  it("reads the licence from OMB_LICENSE_KEY alone too, as a desktop or a Cloud home does", async () => {
    await loadEnterpriseLayer({ dir: LAYER, licenseKey: licence({ tenants: 3 }) });
    expect(tenantAllowance()).toEqual({ limit: 3, licensed: true });
  });

  it("keeps every tenant when the licence lapses, refuses a new one, and allows it again once renewed", async () => {
    const lapsing = licence({ tenants: 5, expires: day(-1), iat: 1 });
    await install(lapsing);
    // In the grace period the licence still counts.
    expect(tenantAllowance()).toEqual({ limit: 5, licensed: true });
    const five = tenants(5);
    expect(tenantRefusal(five, hash("tenant-0"))).toBeNull();
    // Past the grace period: one is free, and the five already here keep working.
    const after = Date.now() + 20 * DAY;
    expect(tenantAllowance(after)).toEqual({ limit: 1, licensed: false });
    for (const tenant of five) expect(tenantRefusal(five, tenant, after)).toBeNull();
    expect(tenantRefusal(five, hash("sixth"), after)).toEqual({ error: "tenant_licence_required", limit: 1, used: 5 });
    await install(licence({ tenants: 6, expires: day(30), iat: 2 }));
    expect(tenantRefusal(five, hash("sixth"))).toBeNull();
  });

  it("keeps the tenants of a server over a renewed, smaller licence", async () => {
    await install(licence({ tenants: 2 }));
    const three = tenants(3);
    for (const tenant of three) expect(tenantRefusal(three, tenant)).toBeNull();
    expect(tenantRefusal(three, hash("fourth"))).toEqual({ error: "tenant_limit", limit: 2, used: 3 });
  });
});
