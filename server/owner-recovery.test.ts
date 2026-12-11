import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireDataDirLease } from "./data-dir-lease.ts";
import { flushAdminActivity } from "./admin-activity.ts";
import { createOwnerRecovery, redeemOwnerRecovery } from "./owner-recovery.ts";
import { PAIRING_CODE_TTL_MS, SessionRegistry } from "./sessions.ts";
import { TEST_ADMIN_OID, TEST_ISSUER, TEST_MEMBER_OID, TEST_TENANT } from "./testing/entra-test-fixtures.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function dir(): string { const value = mkdtempSync(join(tmpdir(), "omb-recovery-")); dirs.push(value); return value; }
const lease = () => ({ release() {} }) as never;
const identity = { issuer: TEST_ISSUER, tenantId: TEST_TENANT, publicUrl: "https://app.example.com" };

async function fixture() {
  const root = dir();
  let now = Date.now();
  const created = await createOwnerRecovery({ dataDir: root, objectId: TEST_ADMIN_OID, email: "Owner@Example.com", ...identity, now: () => now, acquireLease: lease });
  const code = decodeURIComponent(new URL(created.url).hash.slice("#code=".length));
  const sessions = new SessionRegistry({ file: join(root, "sessions.json"), now: () => now });
  const redeem = (overrides: Partial<Parameters<typeof redeemOwnerRecovery>[0]> = {}) => redeemOwnerRecovery({
    dataDir: root, code, browser: true, cookie: true, label: "Recovery browser", source: "192.0.2.1", requestId: "request-1", now: () => now, sessions, ...overrides,
  });
  return { root, created, code, sessions, redeem, advance: (ms: number) => { now += ms; } };
}

describe("offline owner recovery without a user roster", () => {
  it("creates a ten-minute admin grant from explicit operational identity without persisting or auditing its code", async () => {
    const h = await fixture();
    expect(h.created.url).toMatch(/^https:\/\/app\.example\.com\/pair#code=/);
    expect(h.created.user).toEqual({ issuer: TEST_ISSUER, tid: TEST_TENANT, oid: TEST_ADMIN_OID, email: "owner@example.com", role: "admin" });
    expect(h.created.expiresAt - Date.now()).toBeLessThanOrEqual(PAIRING_CODE_TTL_MS);
    expect(readFileSync(join(h.root, "owner-recovery.json"), "utf8")).not.toContain(h.code);
    await flushAdminActivity(h.root);
    expect(readFileSync(join(h.root, "admin-activity", `${new Date().toISOString().slice(0, 7)}.ndjson`), "utf8")).not.toContain(h.code);
  });

  it("redeems only a browser cookie request once into a fixed admin session", async () => {
    const h = await fixture();
    expect(h.redeem({ browser: false })).toBeNull();
    const issued = h.redeem();
    expect(issued).toMatchObject({ ok: true, session: { scopes: ["admin", "client"], expiresAt: issued!.session.createdAt + 8 * 60 * 60_000 } });
    expect(h.sessions.authenticate(issued!.token)).toMatchObject({ authMethod: "owner-recovery", cookieOnly: true, objectId: TEST_ADMIN_OID });
    expect(h.redeem({ requestId: "request-2" })).toBeNull();
  });

  it("expires a grant", async () => {
    const h = await fixture(); h.advance(PAIRING_CODE_TTL_MS + 1);
    expect(h.redeem()).toBeNull();
  });

  it("requires explicit valid object id, email, issuer and tenant, never a users file", async () => {
    const root = dir();
    await expect(createOwnerRecovery({ dataDir: root, objectId: TEST_MEMBER_OID, email: "not-an-email", ...identity, acquireLease: lease })).rejects.toThrow(/profile email/);
    await expect(createOwnerRecovery({ dataDir: root, objectId: "bad", email: "owner@example.com", ...identity, acquireLease: lease })).rejects.toThrow(/object IDs/);
    await expect(createOwnerRecovery({ dataDir: root, objectId: TEST_ADMIN_OID, email: "owner@example.com", ...identity, tenantId: TEST_MEMBER_OID, acquireLease: lease })).rejects.toThrow(/ISSUER/);
    delete process.env.OMB_ENTRA_OIDC_ISSUER;
    delete process.env.OMB_ENTRA_OIDC_TENANT_ID;
    try {
      await expect(createOwnerRecovery({ dataDir: root, objectId: TEST_ADMIN_OID, email: "owner@example.com", publicUrl: identity.publicUrl, acquireLease: lease })).rejects.toThrow(/object IDs/);
      process.env.OMB_ENTRA_OIDC_ISSUER = TEST_ISSUER;
      process.env.OMB_ENTRA_OIDC_TENANT_ID = TEST_TENANT;
      await expect(createOwnerRecovery({ dataDir: root, objectId: TEST_ADMIN_OID, email: "owner@example.com", publicUrl: identity.publicUrl, acquireLease: lease })).resolves.toMatchObject({ user: { role: "admin" } });
    } finally {
      delete process.env.OMB_ENTRA_OIDC_ISSUER;
      delete process.env.OMB_ENTRA_OIDC_TENANT_ID;
    }
  });

  it("refuses a live data-dir lease and releases a successful offline lease", async () => {
    const root = dir();
    const held = acquireDataDirLease(root);
    try {
      await expect(createOwnerRecovery({ dataDir: root, objectId: TEST_ADMIN_OID, email: "owner@example.com", ...identity })).rejects.toThrow();
    } finally { held.release(); }
    const created = await createOwnerRecovery({ dataDir: root, objectId: TEST_ADMIN_OID, email: "owner@example.com", ...identity });
    expect(created.url).toContain("/pair#code=");
    const again = acquireDataDirLease(root); again.release();
  });

  it("leaves wrong-code accounting to the pair exchange fallback", async () => {
    const h = await fixture();
    for (let i = 0; i < 5; i += 1) expect(h.redeem({ code: "AAAA-AAAA-AAAA", requestId: `wrong-${i}` })).toBeNull();
    expect(h.redeem()).toMatchObject({ ok: true });
  });
});
