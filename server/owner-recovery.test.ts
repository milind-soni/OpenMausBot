import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireDataDirLease } from "./data-dir-lease.ts";
import { flushAdminActivity } from "./admin-activity.ts";
import { createOwnerRecovery, redeemOwnerRecovery } from "./owner-recovery.ts";
import { PAIRING_CODE_TTL_MS, SessionRegistry } from "./sessions.ts";
import { readEntraRoster } from "./entra-oidc-config.ts";
import { rosterFixture, TEST_ADMIN_OID, TEST_ISSUER, TEST_MEMBER_OID, TEST_TENANT } from "./testing/entra-test-fixtures.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function dir(): string { const value = mkdtempSync(join(tmpdir(), "omb-recovery-")); dirs.push(value); return value; }
const lease = () => ({ release() {} }) as never;

async function fixture() {
  const root = dir(), usersFile = rosterFixture(root);
  let now = Date.now();
  const created = await createOwnerRecovery({ dataDir: root, objectId: TEST_ADMIN_OID, usersFile, publicUrl: "https://app.example.com", now: () => now, acquireLease: lease });
  const code = decodeURIComponent(new URL(created.url).hash.slice("#code=".length));
  const sessions = new SessionRegistry({
    file: join(root, "sessions.json"), now: () => now,
    entraRoster: identity => readEntraRoster(usersFile).byIdentity(identity.issuer, identity.tenantId, identity.objectId),
  });
  const redeem = (overrides: Partial<Parameters<typeof redeemOwnerRecovery>[0]> = {}) => redeemOwnerRecovery({
    dataDir: root, code, browser: true, cookie: true, label: "Recovery browser", source: "192.0.2.1", requestId: "request-1", now: () => now, sessions,
    roster: identity => readEntraRoster(usersFile).byIdentity(identity.issuer, identity.tenantId, identity.objectId), ...overrides,
  });
  return { root, usersFile, created, code, sessions, redeem, advance: (ms: number) => { now += ms; } };
}

describe("offline owner recovery", () => {
  it("creates a ten-minute admin-only grant without persisting or auditing its code", async () => {
    const h = await fixture();
    expect(h.created.url).toMatch(/^https:\/\/app\.example\.com\/pair#code=/);
    expect(h.created.expiresAt - Date.now()).toBeLessThanOrEqual(PAIRING_CODE_TTL_MS);
    expect(readFileSync(join(h.root, "owner-recovery.json"), "utf8")).not.toContain(h.code);
    await flushAdminActivity(h.root);
    expect(readFileSync(join(h.root, "admin-activity", `${new Date().toISOString().slice(0, 7)}.ndjson`), "utf8")).not.toContain(h.code);
  });

  it("redeems only a browser cookie request once into a fixed roster-bound session", async () => {
    const h = await fixture();
    expect(h.redeem({ browser: false })).toBeNull();
    const issued = h.redeem();
    expect(issued).toMatchObject({ ok: true, session: { scopes: ["admin", "client"], expiresAt: issued!.session.createdAt + 8 * 60 * 60_000 } });
    expect(h.sessions.authenticate(issued!.token)).toMatchObject({ authMethod: "owner-recovery", cookieOnly: true, objectId: TEST_ADMIN_OID });
    expect(h.redeem({ requestId: "request-2" })).toBeNull();
  });

  it("expires a grant and refuses a removed or demoted identity", async () => {
    const expired = await fixture(); expired.advance(PAIRING_CODE_TTL_MS + 1);
    expect(expired.redeem()).toBeNull();
    const removed = await fixture(); writeFileSync(removed.usersFile, JSON.stringify({ version: 1, users: [{ issuer: TEST_ISSUER, tid: TEST_TENANT, oid: TEST_MEMBER_OID, email: "member@example.com", role: "admin" }] }));
    expect(removed.redeem()).toBeNull();
  });

  it("refuses members, unknown identities and ambiguous object ids", async () => {
    const root = dir(), usersFile = rosterFixture(root);
    await expect(createOwnerRecovery({ dataDir: root, objectId: TEST_MEMBER_OID, usersFile, publicUrl: "https://app.example.com", acquireLease: lease })).rejects.toThrow(/mapped admin/);
    await expect(createOwnerRecovery({ dataDir: root, objectId: "55555555-5555-4555-8555-555555555555", usersFile, publicUrl: "https://app.example.com", acquireLease: lease })).rejects.toThrow(/mapped admin/);
  });

  it("refuses a live data-dir lease and releases a successful offline lease", async () => {
    const root = dir(), usersFile = rosterFixture(root);
    const held = acquireDataDirLease(root);
    try {
      await expect(createOwnerRecovery({ dataDir: root, objectId: TEST_ADMIN_OID, usersFile, publicUrl: "https://app.example.com" })).rejects.toThrow();
    } finally { held.release(); }
    const created = await createOwnerRecovery({ dataDir: root, objectId: TEST_ADMIN_OID, usersFile, publicUrl: "https://app.example.com" });
    expect(created.url).toContain("/pair#code=");
    const again = acquireDataDirLease(root); again.release();
  });

  it("leaves wrong-code accounting to the pair exchange fallback", async () => {
    const h = await fixture();
    for (let i = 0; i < 5; i += 1) expect(h.redeem({ code: "AAAA-AAAA-AAAA", requestId: `wrong-${i}` })).toBeNull();
    expect(h.redeem()).toMatchObject({ ok: true });
  });
});
