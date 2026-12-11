import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { jwtVerify, SignJWT } from "jose";
import { EntraOidc } from "./entra-oidc.ts";
import { entraSignInRoute } from "./routes/entra-sign-in.ts";
import { SessionRegistry } from "./sessions.ts";
import { entraConfigFixture, rsaJwk, TEST_ADMIN_OID, TEST_CLIENT, TEST_ISSUER, TEST_TENANT } from "./testing/entra-test-fixtures.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  cleanups.push(() => new Promise<void>(resolve => { if (server.listening) server.close(() => resolve()); else resolve(); }));
  return (server.address() as AddressInfo).port;
}
async function body(req: import("node:http").IncomingMessage): Promise<string> {
  let value = ""; for await (const chunk of req) value += chunk; return value;
}

describe("real OpenMausBot routes against a loopback fake Entra", () => {
  it("completes two independent sign-ins, blocks replay/outage and leaks no protocol secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-entra-e2e-")); cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const config = entraConfigFixture(dir), signing = await rsaJwk();
    let challenge = "", nonce = "", tokenRequests = 0;
    const observed: string[] = [];
    const fakeEntra = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname.endsWith("/.well-known/openid-configuration")) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ issuer: TEST_ISSUER, authorization_endpoint: `https://login.microsoftonline.com/${TEST_TENANT}/oauth2/v2.0/authorize`, token_endpoint: `https://login.microsoftonline.com/${TEST_TENANT}/oauth2/v2.0/token`, jwks_uri: `https://login.microsoftonline.com/${TEST_TENANT}/discovery/v2.0/keys` }));
      } else if (url.pathname.endsWith("/discovery/v2.0/keys")) {
        res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ keys: [signing.jwk] }));
      } else if (url.pathname.endsWith("/oauth2/v2.0/token")) {
        tokenRequests += 1;
        const form = new URLSearchParams(await body(req));
        expect(form.get("client_secret")).toBeNull();
        expect(form.get("scope")).toBeNull();
        expect(form.get("redirect_uri")).toBe(config.callbackUrl);
        expect(createHash("sha256").update(form.get("code_verifier")!).digest("base64url")).toBe(challenge);
        const assertion = form.get("client_assertion")!;
        await jwtVerify(assertion, config.certificate.publicKey, { algorithms: ["RS256"], audience: `https://login.microsoftonline.com/${TEST_TENANT}/oauth2/v2.0/token` });
        const idToken = await new SignJWT({ tid: TEST_TENANT, oid: TEST_ADMIN_OID, nonce, azp: TEST_CLIENT }).setProtectedHeader({ alg: "RS256", kid: signing.jwk.kid })
          .setIssuer(TEST_ISSUER).setAudience(TEST_CLIENT).setIssuedAt().setNotBefore(Math.floor(Date.now() / 1000)).setExpirationTime("5m").sign(signing.privateKey);
        res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ id_token: idToken, access_token: "fake-access-token-not-for-omb", refresh_token: "fake-refresh-token-not-for-omb" }));
      } else { res.statusCode = 404; res.end(); }
    });
    const entraPort = await listen(fakeEntra);
    const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
      const original = String(input);
      const url = new URL(original);
      const loopback = `http://127.0.0.1:${entraPort}${url.pathname}${url.search}`;
      observed.push(original);
      return fetch(loopback, init);
    }) as typeof fetch;
    const entra = new EntraOidc({ config, fetchImpl });
    const sessions = new SessionRegistry({ file: join(dir, "sessions.json"), entraRoster: identity => config.roster.byIdentity(identity.issuer, identity.tenantId, identity.objectId) });
    cleanups.push(() => sessions.close());
    const app = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "https://app.example.com");
      if (await entraSignInRoute({ entra, sessions, cookieName: "session", dataDir: dir }, req, res, url)) return;
      res.statusCode = 404; res.end();
    });
    const appPort = await listen(app), base = `http://127.0.0.1:${appPort}`;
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
      const sessionCookie = callback.headers.get("set-cookie")!.split(",").find(value => value.includes("session=omb_sess_"))!.trim().split(";")[0]!;
      return { callback, sessionCookie, state: authorization.searchParams.get("state")!, flow };
    }
    const first = await signIn(), second = await signIn();
    expect(first.sessionCookie).not.toBe(second.sessionCookie);
    expect(sessions.authenticate(first.sessionCookie.slice("session=".length))).toMatchObject({ email: "owner@example.com", scopes: ["admin", "client"] });
    expect(sessions.authenticate(second.sessionCookie.slice("session=".length))).toMatchObject({ email: "owner@example.com" });
    const replay = await fetch(`${base}/api/auth/entra/callback?code=one-time-fixture-code&state=${first.state}`, { headers: { cookie: first.flow }, redirect: "manual" });
    expect(replay.status).toBe(401);
    expect(tokenRequests).toBe(2);
    await new Promise<void>(resolve => fakeEntra.close(() => resolve()));
    const outageStart = await fetch(`${base}/api/auth/entra/start`, { redirect: "manual" });
    expect(outageStart.status).toBe(303);
    const outageAuthorization = new URL(outageStart.headers.get("location")!);
    const outage = await fetch(`${base}/api/auth/entra/callback?code=outage-code&state=${outageAuthorization.searchParams.get("state")}`, { headers: { cookie: outageStart.headers.get("set-cookie")!.split(";")[0]! }, redirect: "manual" });
    expect(outage.status).toBe(502);
    expect(sessions.authenticate(first.sessionCookie.slice("session=".length))).not.toBeNull();
    sessions.revokeEntraIdentity(TEST_ISSUER, TEST_TENANT, TEST_ADMIN_OID);
    expect(sessions.authenticate(first.sessionCookie.slice("session=".length))).toBeNull();
    const audit = readdirSync(join(dir, "admin-activity")).map(file => readFileSync(join(dir, "admin-activity", file), "utf8")).join("\n");
    for (const text of [audit, ...observed]) {
      expect(text).not.toContain("one-time-fixture-code");
      expect(text).not.toContain("fake-access-token-not-for-omb");
      expect(text).not.toContain("fake-refresh-token-not-for-omb");
      expect(text).not.toContain(first.sessionCookie);
    }
  });
});
