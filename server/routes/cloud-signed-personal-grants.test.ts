import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";

import { cloudRequestSignature } from "../cloud-home.ts";
import { PersonalAutomationGrantStore, revokePersonalAutomationGrantsForEmail } from "../personal-automation-grants.ts";
import { WonderWorkLiteLLMBroker } from "../personal-litellm.ts";
import { personKey } from "../person-key.ts";
import { SessionRegistry } from "../sessions.ts";
import { CLOUD_TEAM_MEMBER_LEFT_PATH, createCloudSignedRoutes } from "./cloud-signed.ts";

const dirs: string[] = [];
const automationFlag = process.env.PERSONAL_LITELLM_AUTOMATION_ENABLED;
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (automationFlag === undefined) delete process.env.PERSONAL_LITELLM_AUTOMATION_ENABLED; else process.env.PERSONAL_LITELLM_AUTOMATION_ENABLED = automationFlag;
});

const secret = "S".repeat(43);
const issuer = "https://login.microsoftonline.com/tenant/v2.0";
const users = [
  { email: "a@example.test", tenantId: "tenant-a", objectId: "object-a" },
  { email: "b@example.test", tenantId: "tenant-b", objectId: "object-b" },
];

describe("signed offboarding and personal automation grants", () => {
  it("revokes durable stable identities after sessions expire and blocks the handed-over grant", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-offboarding-grants-")); dirs.push(dir);
    const now = () => 1_800_000_000_000;
    const sessions = new SessionRegistry({ file: join(dir, "sessions.json"), now });
    let grants = new PersonalAutomationGrantStore({ file: join(dir, "grants.json"), now });
    for (const [index, user] of users.entries()) {
      const issued = sessions.issueEntra({ label: user.email, issuer, tenantId: user.tenantId, objectId: user.objectId, email: user.email, role: index === 0 ? "admin" : "member" });
      const person = personKey(issued.session);
      grants.issue("routine", `entra-${index}`, { issuer, tenantId: user.tenantId, objectId: user.objectId, person }, [user.email]);
      grants.issue("routine", `legacy-${index}`, { issuer, tenantId: user.tenantId, objectId: user.objectId, person: personKey({ id: "", email: user.email }) });
    }
    expect(grants.list()).toHaveLength(4);
    expect(readFileSync(join(dir, "grants.json"), "utf8")).not.toContain(users[0]!.email);
    const identities = readFileSync(grants.identityFile, "utf8");
    expect(identities).toContain(users[0]!.email);
    expect(identities).not.toMatch(/sessionId|token|secret|apiKey/i);
    expect(statSync(grants.identityFile).mode & 0o777).toBe(0o600);
    for (const session of sessions.list()) sessions.revoke(session.id);
    expect(sessions.list()).toEqual([]);
    grants = new PersonalAutomationGrantStore({ file: join(dir, "grants.json"), now });
    expect(grants.stablePeopleForEmail(users[0]!.email)).toHaveLength(1);
    let counter = 0;
    const handle = createCloudSignedRoutes({
      secret, sessions, now, team: { id: "team", name: "Team" }, health: { report: () => ({}) as never },
      memberLeft: async (email) => ({ revoked: revokePersonalAutomationGrantsForEmail(grants, sessions, email) }),
    });
    const send = async (email: string) => {
      const method = "POST", body = JSON.stringify({ email }), timestamp = String(Math.floor(now() / 1000)), nonce = `nonce-${String(++counter).padStart(12, "0")}`;
      const headers = {
        "content-type": "application/json", "x-omb-cloud-timestamp": timestamp, "x-omb-cloud-nonce": nonce,
        "x-omb-cloud-signature": `v1=${cloudRequestSignature(secret, timestamp, nonce, method, CLOUD_TEAM_MEMBER_LEFT_PATH, body)}`,
      };
      const req = Object.assign(new PassThrough(), { method, url: CLOUD_TEAM_MEMBER_LEFT_PATH, headers, socket: { remoteAddress: "127.0.0.1" } }) as unknown as IncomingMessage;
      let status = 0, text = "";
      const res = { setHeader() {}, writeHead(code: number) { status = code; }, end(data: string) { text = data; } } as unknown as ServerResponse;
      const url = new URL(CLOUD_TEAM_MEMBER_LEFT_PATH, "http://localhost");
      const answered = handle({ req, res, url, path: url.pathname, method });
      (req as unknown as PassThrough).end(body);
      return { answered: await answered, status, body: text ? JSON.parse(text) : null };
    };
    expect(await send(users[0]!.email)).toMatchObject({ answered: true, status: 200, body: { ok: true, revoked: 2 } });
    expect(grants.list().map((grant) => grant.grantId).sort()).toEqual(["routine:entra-1", "routine:legacy-1"]);
    process.env.PERSONAL_LITELLM_AUTOMATION_ENABLED = "true";
    let upstream = 0;
    const broker = new WonderWorkLiteLLMBroker(sessions, { grants, fetch: async () => { upstream++; return new Response(); } });
    await expect(broker.resolve({ kind: "automation", grantId: "routine:entra-0" })).rejects.toThrow("no personal LiteLLM grant");
    expect(upstream).toBe(0);
    expect(await send(users[1]!.email)).toMatchObject({ answered: true, status: 200, body: { ok: true, revoked: 2 } });
    expect(grants.list()).toEqual([]);
  });
});
