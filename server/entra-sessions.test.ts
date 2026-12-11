import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ENTRA_SESSION_TTL_MS, SessionRegistry } from "./sessions.ts";
import { TEST_ADMIN_OID, TEST_ISSUER, TEST_TENANT } from "./testing/entra-test-fixtures.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "omb-entra-sessions-")); dirs.push(dir);
  let now = 1_700_000_000_000;
  let mapped: { email: string; role: "admin" | "member" } | null = { email: "owner@example.com", role: "admin" };
  let failRoster = false;
  const revoked: string[] = [];
  const sessions = new SessionRegistry({
    file: join(dir, "sessions.json"), now: () => now,
    entraRoster: () => { if (failRoster) throw new Error("roster unavailable"); return mapped; },
    onRosterRevoked: session => revoked.push(session.id),
  });
  const identity = { issuer: TEST_ISSUER, tenantId: TEST_TENANT, objectId: TEST_ADMIN_OID, email: "owner@example.com" };
  return { sessions, identity, advance: (ms: number) => { now += ms; }, setMapped: (value: typeof mapped) => { mapped = value; }, setFailRoster: (value: boolean) => { failRoster = value; }, revoked };
}

describe("fixed roster-bound Entra sessions", () => {
  it("issues an absolute eight-hour cookie-only session independent of generic TTL settings", () => {
    const h = fixture();
    const issued = h.sessions.issueEntra({ ...h.identity, label: "Desktop", role: "admin" });
    expect(issued.session.expiresAt - issued.session.createdAt).toBe(ENTRA_SESSION_TTL_MS);
    expect(issued.session.scopes).toEqual(["admin", "client"]);
    expect(h.sessions.authenticate(issued.token)).toMatchObject({ cookieOnly: true, authMethod: "entra-oidc", objectId: TEST_ADMIN_OID });
    h.advance(ENTRA_SESSION_TTL_MS - 1_000);
    expect(h.sessions.renew(issued.session.id)).toBe(false);
    expect(h.sessions.authenticate(issued.token)!.expiresAt).toBe(issued.session.expiresAt);
    h.advance(1_001);
    expect(h.sessions.authenticate(issued.token)).toBeNull();
  });

  it("supports independent devices and revokes every matching session and ticket", () => {
    const h = fixture();
    const first = h.sessions.issueEntra({ ...h.identity, label: "Desktop", role: "admin" });
    const second = h.sessions.issueEntra({ ...h.identity, label: "Phone", role: "admin" });
    expect(first.token).not.toBe(second.token);
    const ticket = h.sessions.issueStreamTicket(second.session.id).ticket;
    expect(h.sessions.revokeEntraIdentity(TEST_ISSUER, TEST_TENANT, TEST_ADMIN_OID)).toBe(2);
    expect(h.sessions.authenticate(first.token)).toBeNull();
    expect(h.sessions.authenticate(second.token)).toBeNull();
    expect(h.sessions.redeemStreamTicket(ticket)).toBeNull();
  });

  it("revokes on removal, demotion, email conflict and roster outage", () => {
    for (const change of ["removal", "demotion", "email", "outage"] as const) {
      const h = fixture();
      const issued = h.sessions.issueEntra({ ...h.identity, label: change, role: "admin" });
      if (change === "removal") h.setMapped(null);
      if (change === "demotion") h.setMapped({ email: "owner@example.com", role: "member" });
      if (change === "email") h.setMapped({ email: "different@example.com", role: "admin" });
      else if (change === "outage") h.setFailRoster(true);
      expect(h.sessions.authenticate(issued.token)).toBeNull();
      expect(h.revoked).toContain(issued.session.id);
    }
  });

  it("requires fresh SSO after a member-to-admin promotion", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-entra-member-")); dirs.push(dir);
    let role: "member" | "admin" = "member";
    const sessions = new SessionRegistry({ file: join(dir, "sessions.json"), entraRoster: () => ({ email: "owner@example.com", role }) });
    const issued = sessions.issueEntra({ issuer: TEST_ISSUER, tenantId: TEST_TENANT, objectId: TEST_ADMIN_OID, email: "owner@example.com", label: "member", role });
    role = "admin";
    expect(sessions.authenticate(issued.token)).toBeNull();
  });

  it("does not persist a raw session token and does not revive it after restart", () => {
    const h = fixture();
    const issued = h.sessions.issueEntra({ ...h.identity, label: "Desktop", role: "admin" });
    h.sessions.close();
    const file = join(dirs.at(-1)!, "sessions.json");
    expect(readFileSync(file, "utf8")).not.toContain(issued.token);
    const reopened = new SessionRegistry({ file, now: () => 1_700_000_000_000, entraRoster: () => ({ email: "owner@example.com", role: "admin" }) });
    expect(reopened.authenticate(issued.token)).toMatchObject({ id: issued.session.id, expiresAt: issued.session.expiresAt });
    reopened.close();
  });
});
