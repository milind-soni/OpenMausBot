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
import { rsaJwk, TEST_ADMIN_OID, TEST_CLIENT, TEST_ISSUER, TEST_TENANT } from "./testing/entra-test-fixtures.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function body(req: import("node:http").IncomingMessage): Promise<string> {
  let value = ""; for await (const chunk of req) value += chunk; return value;
}

describe("server/index Entra routes against a loopback fake Entra", () => {
  it("completes two independent sign-ins, blocks replay/outage and preserves local revocation", async () => {
    const signing = await rsaJwk();
    let challenge = "", nonce = "", tokenRequests = 0;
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
        const idToken = await new SignJWT({ tid: TEST_TENANT, oid: TEST_ADMIN_OID, nonce, azp: TEST_CLIENT }).setProtectedHeader({ alg: "RS256", kid: signing.jwk.kid })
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
    async function signIn() {
      const started = await fetch(`${base}/api/auth/entra/start`, { redirect: "manual" });
      expect(started.status).toBe(303);
      const authorization = new URL(started.headers.get("location")!);
      challenge = authorization.searchParams.get("code_challenge")!;
      nonce = authorization.searchParams.get("nonce")!;
      const flow = started.headers.get("set-cookie")!.split(";")[0]!;
      const callback = await fetch(`${base}/api/auth/entra/callback?code=one-time-fixture-code&state=${encodeURIComponent(authorization.searchParams.get("state")!)}`, { headers: { cookie: flow }, redirect: "manual" });
      expect(callback.status).toBe(303);
      expect(callback.headers.get("location")).toBe("/");
      const sessionCookie = callback.headers.get("set-cookie")!.split(",").find(value => value.includes("omb_session_"))!.trim().split(";")[0]!;
      return { callback, sessionCookie, state: authorization.searchParams.get("state")!, flow };
    }
    const first = await signIn(), second = await signIn();
    expect(first.sessionCookie).not.toBe(second.sessionCookie);
    const session = async (cookie: string) => fetch(`${base}/api/auth/session`, { headers: { cookie, origin: base } });
    expect(await (await session(first.sessionCookie)).json()).toMatchObject({ kind: "session", email: "owner@example.com", scopes: ["admin", "client"] });
    expect((await session(second.sessionCookie)).status).toBe(200);
    const replay = await fetch(`${base}/api/auth/entra/callback?code=one-time-fixture-code&state=${first.state}`, { headers: { cookie: first.flow }, redirect: "manual" });
    expect(replay.status).toBe(401);
    expect(tokenRequests).toBe(2);
    await new Promise<void>(resolve => fakeEntra.close(() => resolve()));
    const outageStart = await fetch(`${base}/api/auth/entra/start`, { redirect: "manual" });
    expect(outageStart.status).toBe(303);
    const outageAuthorization = new URL(outageStart.headers.get("location")!);
    const outage = await fetch(`${base}/api/auth/entra/callback?code=outage-code&state=${outageAuthorization.searchParams.get("state")}`, { headers: { cookie: outageStart.headers.get("set-cookie")!.split(";")[0]! }, redirect: "manual" });
    expect(outage.status).toBe(502);
    expect((await session(first.sessionCookie)).status).toBe(200);
    const revoked = await fetch(`${base}/api/auth/entra/revoke`, { method: "POST", headers: { cookie: first.sessionCookie, origin: base, "content-type": "application/json" }, body: JSON.stringify({ issuer: TEST_ISSUER, tenantId: TEST_TENANT, objectId: TEST_ADMIN_OID }) });
    expect(revoked.status).toBe(200);
    expect((await session(first.sessionCookie)).status).toBe(401);
    expect((await session(second.sessionCookie)).status).toBe(401);
    await flushAdminActivity(fixture.dataDir);
    const audit = readdirSync(join(fixture.dataDir, "admin-activity")).map(file => readFileSync(join(fixture.dataDir, "admin-activity", file), "utf8")).join("\n");
    for (const text of [audit, ...observed]) {
      expect(text).not.toContain("one-time-fixture-code");
      expect(text).not.toContain("fake-access-token-not-for-omb");
      expect(text).not.toContain("fake-refresh-token-not-for-omb");
      expect(text).not.toContain(first.sessionCookie);
    }
  }, 120_000);
});
