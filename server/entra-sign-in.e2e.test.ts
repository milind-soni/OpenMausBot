import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { jwtVerify, SignJWT } from "jose";
import { flushAdminActivity } from "./admin-activity.ts";
import { launchEntraServerFixture, type EntraServerFixture } from "./testing/entra-server-fixture.ts";
import { readEntraCredentials } from "./entra-oidc-config.ts";
import { rsaJwk, TEST_ADMIN_OID, TEST_CLIENT, TEST_ISSUER, TEST_MEMBER_OID, TEST_TENANT } from "./testing/entra-test-fixtures.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function body(req: import("node:http").IncomingMessage): Promise<string> {
  let value = ""; for await (const chunk of req) value += chunk; return value;
}

describe("server/index Entra routes against a loopback fake Entra", () => {
  it("uses app roles, preserves person data across profile changes and keeps local eight-hour semantics", async () => {
    const signing = await rsaJwk();
    let challenge = "", nonce = "", tokenRequests = 0;
    let next = { oid: TEST_ADMIN_OID, email: "owner@example.com", roles: ["OpenMausBot.Admin"] as unknown, enabled: true };
    const observed: string[] = [];
    const fakeEntra = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      observed.push(url.pathname);
      if (url.pathname.endsWith("/.well-known/openid-configuration")) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ issuer: TEST_ISSUER, authorization_endpoint: `https://login.microsoftonline.com/${TEST_TENANT}/oauth2/v2.0/authorize`, token_endpoint: `https://login.microsoftonline.com/${TEST_TENANT}/oauth2/v2.0/token`, jwks_uri: `https://login.microsoftonline.com/${TEST_TENANT}/discovery/v2.0/keys` }));
      } else if (url.pathname.endsWith("/discovery/v2.0/keys")) {
        res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ keys: [signing.jwk] }));
      } else if (url.pathname.endsWith("/oauth2/v2.0/token")) {
        tokenRequests += 1;
        const form = new URLSearchParams(await body(req));
        expect(form.get("client_secret")).toBeNull();
        expect(form.get("redirect_uri")).toBe("https://app.example.com/api/auth/entra/callback");
        expect(createHash("sha256").update(form.get("code_verifier")!).digest("base64url")).toBe(challenge);
        const credentials = readEntraCredentials(fixture.privateKeyFile, fixture.certificateFile);
        await jwtVerify(form.get("client_assertion")!, credentials.certificate.publicKey, { algorithms: ["RS256"], audience: `https://login.microsoftonline.com/${TEST_TENANT}/oauth2/v2.0/token` });
        if (!next.enabled) { res.statusCode = 400; res.end(JSON.stringify({ error: "disabled" })); return; }
        const idToken = await new SignJWT({ tid: TEST_TENANT, oid: next.oid, nonce, azp: TEST_CLIENT, email: next.email, preferred_username: next.email, name: "Profile Only", roles: next.roles }).setProtectedHeader({ alg: "RS256", kid: signing.jwk.kid })
          .setIssuer(TEST_ISSUER).setAudience(TEST_CLIENT).setIssuedAt().setNotBefore(Math.floor(Date.now() / 1000)).setExpirationTime("5m").sign(signing.privateKey);
        res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ id_token: idToken, access_token: "fake-access-token-not-for-omb", refresh_token: "fake-refresh-token-not-for-omb" }));
      } else { res.statusCode = 404; res.end(); }
    });
    await new Promise<void>(resolve => fakeEntra.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>(resolve => { if (fakeEntra.listening) fakeEntra.close(() => resolve()); else resolve(); }));
    const entraPort = (fakeEntra.address() as AddressInfo).port;
    const fixture: EntraServerFixture = await launchEntraServerFixture(entraPort);
    cleanups.push(() => fixture.close());
    await fixture.start();
    const base = fixture.url;
    async function signIn(expectedStatus = 303, sources?: { start: string; callback: string }) {
      const started = await fetch(`${base}/api/auth/entra/start`, { headers: sources ? { "x-forwarded-for": sources.start } : undefined, redirect: "manual" });
      expect(started.status).toBe(303);
      const authorization = new URL(started.headers.get("location")!);
      challenge = authorization.searchParams.get("code_challenge")!;
      nonce = authorization.searchParams.get("nonce")!;
      const flow = started.headers.get("set-cookie")!.split(";")[0]!;
      const callback = await fetch(`${base}/api/auth/entra/callback?code=one-time-fixture-code&state=${encodeURIComponent(authorization.searchParams.get("state")!)}`, { headers: { cookie: flow, ...(sources ? { "x-forwarded-for": sources.callback } : {}) }, redirect: "manual" });
      expect(callback.status).toBe(expectedStatus);
      const sessionCookie = callback.headers.get("set-cookie")?.split(",").find(value => value.includes("omb_session_"))?.trim().split(";")[0];
      return { callback, sessionCookie, state: authorization.searchParams.get("state")!, flow };
    }
    const session = async (cookie: string | undefined) => fetch(`${base}/api/auth/session`, { headers: { cookie: cookie ?? "", origin: base } });
    const first = await signIn(), second = await signIn();
    expect(first.sessionCookie).not.toBe(second.sessionCookie);
    expect(first.callback.headers.get("set-cookie")).toMatch(/Max-Age=28(799|800)/);
    expect(await (await session(first.sessionCookie)).json()).toMatchObject({ kind: "session", email: "owner@example.com", scopes: ["admin", "client"] });
    expect((await session(second.sessionCookie)).status).toBe(200);
    const changedSource = await signIn(303, { start: "203.0.113.10", callback: "198.51.100.20" });
    expect(await (await session(changedSource.sessionCookie)).json()).toMatchObject({ kind: "session", email: "owner@example.com", scopes: ["admin", "client"] });
    const named = await fetch(`${base}/api/me`, { method: "PUT", headers: { cookie: first.sessionCookie!, origin: base, "content-type": "application/json" }, body: JSON.stringify({ displayName: "Stable Person" }) });
    expect(named.status).toBe(200);

    next = { oid: TEST_ADMIN_OID, email: "changed-upn@example.com", roles: ["Directory.Readers", "OpenMausBot.Member"], enabled: true };
    const member = await signIn();
    expect(await (await session(member.sessionCookie)).json()).toMatchObject({ email: "changed-upn@example.com", scopes: ["client"] });
    const continuity = await fetch(`${base}/api/me`, { headers: { cookie: member.sessionCookie!, origin: base } });
    expect(await continuity.json()).toMatchObject({ displayName: "Stable Person" });
    expect(await (await session(first.sessionCookie)).json()).toMatchObject({ email: "owner@example.com", scopes: ["admin", "client"] });

    next = { oid: TEST_MEMBER_OID, email: "member@example.com", roles: ["OpenMausBot.Member"], enabled: true };
    const otherMember = await signIn();
    expect(await (await session(otherMember.sessionCookie)).json()).toMatchObject({ email: "member@example.com", scopes: ["client"] });
    for (const roles of [undefined, ["Unknown.Role"], ["OpenMausBot.Admin", "OpenMausBot.Member"], "OpenMausBot.Admin"]) {
      next = { oid: TEST_MEMBER_OID, email: "member@example.com", roles, enabled: true };
      await signIn(401);
    }
    next = { ...next, roles: ["OpenMausBot.Member"], enabled: false };
    await signIn(502);
    expect((await session(first.sessionCookie)).status).toBe(200);

    for (const path of ["/api/auth/email/start", "/api/auth/email/verify"]) {
      const otp = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(otp.status).toBe(404);
    }
    const replay = await fetch(`${base}/api/auth/entra/callback?code=one-time-fixture-code&state=${first.state}`, { headers: { cookie: first.flow }, redirect: "manual" });
    expect(replay.status).toBe(401);
    await new Promise<void>(resolve => fakeEntra.close(() => resolve()));
    next = { oid: TEST_ADMIN_OID, email: "owner@example.com", roles: ["OpenMausBot.Admin"], enabled: true };
    const outageStart = await fetch(`${base}/api/auth/entra/start`, { redirect: "manual" });
    expect(outageStart.status).toBe(303);
    const outageAuthorization = new URL(outageStart.headers.get("location")!);
    const outage = await fetch(`${base}/api/auth/entra/callback?code=outage-code&state=${outageAuthorization.searchParams.get("state")}`, { headers: { cookie: outageStart.headers.get("set-cookie")!.split(";")[0]! }, redirect: "manual" });
    expect(outage.status).toBe(502);
    expect((await session(first.sessionCookie)).status).toBe(200);
    const revoked = await fetch(`${base}/api/auth/entra/revoke`, { method: "POST", headers: { cookie: first.sessionCookie!, origin: base, "content-type": "application/json" }, body: JSON.stringify({ issuer: TEST_ISSUER, tenantId: TEST_TENANT, objectId: TEST_ADMIN_OID }) });
    expect(revoked.status).toBe(200);
    expect((await session(first.sessionCookie)).status).toBe(401);
    expect((await session(second.sessionCookie)).status).toBe(401);
    expect((await session(changedSource.sessionCookie)).status).toBe(401);
    expect((await session(member.sessionCookie)).status).toBe(401);
    expect((await session(otherMember.sessionCookie)).status).toBe(200);
    const memberRevoke = await fetch(`${base}/api/auth/entra/revoke`, { method: "POST", headers: { cookie: otherMember.sessionCookie!, origin: base, "content-type": "application/json" }, body: JSON.stringify({ issuer: TEST_ISSUER, tenantId: TEST_TENANT, objectId: TEST_ADMIN_OID }) });
    expect(memberRevoke.status).toBe(403);
    await flushAdminActivity(fixture.dataDir);
    const audit = readdirSync(join(fixture.dataDir, "admin-activity")).map(file => readFileSync(join(fixture.dataDir, "admin-activity", file), "utf8")).join("\n");
    expect(audit).not.toContain("source_mismatch");
    for (const text of [audit, ...observed]) {
      expect(text).not.toContain("one-time-fixture-code");
      expect(text).not.toContain("fake-access-token-not-for-omb");
      expect(text).not.toContain("fake-refresh-token-not-for-omb");
      expect(text).not.toContain(first.sessionCookie);
    }
  }, 120_000);
});
