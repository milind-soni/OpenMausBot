import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { personKey } from "./person-key.ts";
import { ENTRA_SESSION_TTL_MS, SessionRegistry } from "./sessions.ts";
import { TEST_ADMIN_OID, TEST_ISSUER, TEST_TENANT } from "./testing/entra-test-fixtures.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "omb-entra-sessions-")); dirs.push(dir);
  let now = 1_700_000_000_000;
  const sessions = new SessionRegistry({ file: join(dir, "sessions.json"), now: () => now });
  const identity = { issuer: TEST_ISSUER, tenantId: TEST_TENANT, objectId: TEST_ADMIN_OID, email: "owner@example.com" };
  return { sessions, identity, advance: (ms: number) => { now += ms; } };
}

describe("fixed local Entra sessions", () => {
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

  it("does not widen, narrow or revoke an existing session when a later sign-in has another role or profile", () => {
    const h = fixture();
    const member = h.sessions.issueEntra({ ...h.identity, label: "Member", role: "member" });
    const admin = h.sessions.issueEntra({ ...h.identity, email: "renamed@example.com", label: "Admin", role: "admin" });
    expect(h.sessions.authenticate(member.token)).toMatchObject({ scopes: ["client"], email: "owner@example.com" });
    expect(h.sessions.authenticate(admin.token)).toMatchObject({ scopes: ["admin", "client"], email: "renamed@example.com" });
  });

  it("retains verified Entra group ids for Project authorization without exposing them in the public session", () => {
    const h = fixture();
    const group = "11111111-1111-4111-8111-111111111111";
    const issued = h.sessions.issueEntra({ ...h.identity, label: "Project", role: "member", groups: [group.toUpperCase()] });
    expect(h.sessions.authenticate(issued.token)?.entraGroups).toEqual([group]);
    expect(issued.session).not.toHaveProperty("entraGroups");
  });

  it("keys Entra and recovery person data by issuer, tenant and object id across email and UPN changes", () => {
    const h = fixture();
    const first = h.sessions.issueEntra({ ...h.identity, label: "First", role: "member" });
    const second = h.sessions.issueEntra({ ...h.identity, email: "new-upn@example.com", label: "Second", role: "admin" });
    const recovery = h.sessions.issueEntra({ ...h.identity, email: "recovery@example.com", label: "Recovery", role: "admin", authMethod: "owner-recovery" });
    const firstRecord = h.sessions.authenticate(first.token)!;
    expect(personKey(h.sessions.authenticate(second.token)!)).toBe(personKey(firstRecord));
    expect(personKey(h.sessions.authenticate(recovery.token)!)).toBe(personKey(firstRecord));
    expect(personKey(h.sessions.list().find(session => session.id === second.session.id)!)).toBe(personKey(firstRecord));
    expect(personKey(firstRecord)).not.toBe(personKey({ id: first.session.id, email: first.session.email }));
    expect(personKey({ id: "legacy", email: "owner@example.com" })).toBe(personKey({ id: "other", email: "OWNER@example.com" }));
  });

  it.each([
    ["without email", undefined],
    ["with email", "owner@example.com"],
  ])("drops Entra and recovery sessions %s after an unclean restart", (_profile, email) => {
    const h = fixture();
    const file = join(dirs.at(-1)!, "sessions.json");
    const identity = { ...h.identity, ...(email ? { email } : { email: undefined }) };
    const entra = h.sessions.issueEntra({ ...identity, label: "Entra", role: "admin" });
    const recovery = h.sessions.issueEntra({ ...identity, label: "Recovery", role: "admin", authMethod: "owner-recovery" });
    const restarted = new SessionRegistry({ file, now: () => 1_700_000_000_000 });
    expect(restarted.authenticate(entra.token)).toBeNull();
    expect(restarted.authenticate(recovery.token)).toBeNull();
    restarted.close();
  });

  it("does not persist a raw session token and preserves its absolute expiry after restart", () => {
    const h = fixture();
    const issued = h.sessions.issueEntra({ ...h.identity, label: "Desktop", role: "admin" });
    h.sessions.close();
    const file = join(dirs.at(-1)!, "sessions.json");
    expect(readFileSync(file, "utf8")).not.toContain(issued.token);
    const reopened = new SessionRegistry({ file, now: () => 1_700_000_000_000 });
    expect(reopened.authenticate(issued.token)).toMatchObject({ id: issued.session.id, expiresAt: issued.session.expiresAt });
    reopened.close();
  });
});
