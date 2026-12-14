import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { automationGrantId, PersonalAutomationGrantStore } from "./personal-automation-grants.ts";
import { currentPersonalRequest, LITELLM_BASE_URL, WONDERWORK_BROKER_BASE_URL, WonderWorkLiteLLMBroker } from "./personal-litellm.ts";
import { personKey } from "./person-key.ts";
import { SessionRegistry } from "./sessions.ts";

const dirs: string[] = [];
const saved = { url: process.env.WONDERWORK_INTERNAL_URL, secret: process.env.WONDERWORK_MAUSBOT_SERVICE_SECRET, enabled: process.env.PERSONAL_LITELLM_AUTOMATION_ENABLED };
const issuer = "https://login.microsoftonline.com/tenant/v2.0";
const A = { tenantId: "tenant-a", objectId: "object-a" };
const B = { tenantId: "tenant-b", objectId: "object-b" };
const KEY_A = "fixture-personal-key-A";
const KEY_B = "fixture-personal-key-B";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "omb-automation-grants-")); dirs.push(dir);
  const sessions = new SessionRegistry({ file: join(dir, "sessions.json") });
  const sessionA = sessions.issueEntra({ label: "A", issuer, ...A, email: "a@example.test", role: "admin" });
  const sessionB = sessions.issueEntra({ label: "B", issuer, ...B, email: "b@example.test", role: "member" });
  const grants = new PersonalAutomationGrantStore({ file: join(dir, "grants.json") });
  return { dir, sessions, grants, personA: personKey(sessionA.session), personB: personKey(sessionB.session) };
}

function response(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

beforeEach(() => {
  process.env.WONDERWORK_INTERNAL_URL = WONDERWORK_BROKER_BASE_URL;
  process.env.WONDERWORK_MAUSBOT_SERVICE_SECRET = "fixture-service-secret";
  process.env.PERSONAL_LITELLM_AUTOMATION_ENABLED = "true";
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of Object.entries({ WONDERWORK_INTERNAL_URL: saved.url, WONDERWORK_MAUSBOT_SERVICE_SECRET: saved.secret, PERSONAL_LITELLM_AUTOMATION_ENABLED: saved.enabled })) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  vi.restoreAllMocks();
});

describe("persisted personal automation grants", () => {
  it("persists only the verified principal and binding, with owner-only rebind and restart", () => {
    const { dir, grants, personA, personB } = fixture();
    const grant = grants.issue("routine", "routine-a", { issuer, ...A, person: personA });
    expect(grant).toMatchObject({ grantId: "routine:routine-a", automationId: "routine-a", purpose: "routine", issuer, ...A, person: personA });
    expect(grant).not.toHaveProperty("sessionId");
    expect(statSync(grants.file).mode & 0o777).toBe(0o600);
    const persisted = readFileSync(grants.file, "utf8");
    for (const forbidden of [KEY_A, KEY_B, "fixture-service-secret", "sessionId", "WWMB", "token", "secret"]) expect(persisted).not.toContain(forbidden);
    expect(() => grants.issue("routine", "routine-a", { issuer, ...B, person: personB })).toThrow("Only the automation grant owner");
    const restored = new PersonalAutomationGrantStore({ file: join(dir, "grants.json") });
    expect(restored.resolve(grant.grantId)).toEqual(grant);
    expect(restored.revokeAutomation("routine", "routine-a")).toBe(true);
    expect(() => restored.resolve(grant.grantId)).toThrow("no personal LiteLLM grant");
    expect(restored.issue("routine", "routine-a", { issuer, ...B, person: personB }).person).toBe(personB);
  });

  it("revokes all of an offboarded person's grants and fails closed on malformed persistence", () => {
    const { grants, personA, personB } = fixture();
    grants.issue("routine", "a", { issuer, ...A, person: personA });
    grants.issue("webhook", "b", { issuer, ...B, person: personB });
    expect(grants.revokePerson(personA)).toBe(1);
    expect(grants.list().map((grant) => grant.grantId)).toEqual(["webhook:b"]);
    writeFileSync(grants.file, JSON.stringify({ version: 1, grants: [{ ...grants.list()[0], secret: KEY_B }] }));
    const malformed = new PersonalAutomationGrantStore({ file: grants.file });
    expect(() => malformed.resolve("webhook:b")).toThrow("could not be read");
  });
});

describe("offline WonderWork broker contract", () => {
  it("keeps automation credential-only, with no acting-person or session authority", () => {
    const context = currentPersonalRequest({ kind: "automation", grantId: "routine:credential-only" });
    expect(context).toEqual({ kind: "automation", grantId: "routine:credential-only" });
    expect(context).not.toHaveProperty("person");
    expect(context).not.toHaveProperty("threadId");
    expect(context).not.toHaveProperty("generation");
    expect(context).not.toHaveProperty("sessionId");
  });

  it("uses only tenantId/objectId after all sessions expire and across a broker/store restart", async () => {
    const { dir, sessions, grants, personA } = fixture();
    grants.issue("routine", "offline", { issuer, ...A, person: personA });
    for (const session of sessions.list()) sessions.revoke(session.id);
    const bodies: unknown[] = [];
    const audit: unknown[] = [];
    const makeBroker = () => new WonderWorkLiteLLMBroker(sessions, {
      grants: new PersonalAutomationGrantStore({ file: join(dir, "grants.json") }), audit: (entry) => audit.push(entry),
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return response({ secret: KEY_A, baseUrl: LITELLM_BASE_URL, keyId: "key-a", updatedAt: 1 });
      },
    });
    const context = { kind: "automation" as const, grantId: automationGrantId("routine", "offline") };
    await expect(makeBroker().resolve(context)).resolves.toMatchObject({ secret: KEY_A });
    await expect(makeBroker().resolve(context)).resolves.toMatchObject({ secret: KEY_A });
    expect(bodies).toEqual([
      { tenantId: A.tenantId, objectId: A.objectId, requestId: expect.any(String) },
      { tenantId: A.tenantId, objectId: A.objectId, requestId: expect.any(String) },
    ]);
    expect(audit).toEqual(Array(2).fill({ requestId: expect.any(String), person: personA, keyId: "key-a", outcome: "resolved", status: 200, purpose: "routine", automationId: "offline" }));
    expect(JSON.stringify(audit)).not.toContain(KEY_A);
  });

  it("refuses no grant, cross-user substitution, payload principal fields, and disabled automation before upstream", async () => {
    const { sessions, grants, personA, personB } = fixture();
    grants.issue("webhook", "owned", { issuer, ...A, person: personA });
    let calls = 0;
    let posted: any;
    const broker = new WonderWorkLiteLLMBroker(sessions, { grants, fetch: async (_url, init) => {
      calls++; posted = JSON.parse(String(init?.body));
      return response({ secret: KEY_A, baseUrl: LITELLM_BASE_URL, keyId: "key-a", updatedAt: 1 });
    } });
    await expect(broker.resolve({ kind: "automation", grantId: "webhook:missing" })).rejects.toThrow("no personal LiteLLM grant");
    await expect(broker.resolve({ kind: "automation", grantId: "webhook:owned", person: personB, tenantId: B.tenantId, objectId: B.objectId } as never)).resolves.toMatchObject({ secret: KEY_A });
    expect(posted).toEqual({ tenantId: A.tenantId, objectId: A.objectId, requestId: expect.any(String) });
    expect(calls).toBe(1);
    process.env.PERSONAL_LITELLM_AUTOMATION_ENABLED = "false";
    await expect(broker.resolve({ kind: "automation", grantId: "webhook:owned" })).rejects.toThrow("disabled");
    expect(calls).toBe(1);
  });

  it("distinguishes routine and webhook audits and fails closed when WonderWork removes the active key", async () => {
    const { sessions, grants, personA } = fixture();
    grants.issue("webhook", "removed", { issuer, ...A, person: personA });
    const audit: unknown[] = [];
    const broker = new WonderWorkLiteLLMBroker(sessions, { grants, audit: (entry) => audit.push(entry), fetch: async () => response({ error: "removed" }, 404) });
    await expect(broker.resolve({ kind: "automation", grantId: "webhook:removed" })).rejects.toMatchObject({ status: 409 });
    expect(audit).toEqual([{ requestId: expect.any(String), person: personA, outcome: "refused", status: 409, purpose: "webhook", automationId: "removed" }]);
    expect(JSON.stringify(audit)).not.toContain("fixture-service-secret");
  });
});
