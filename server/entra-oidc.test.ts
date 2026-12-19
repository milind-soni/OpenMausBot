import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { jwtVerify, SignJWT } from "jose";
import { EntraOidc, EntraOidcError, ENTRA_FLOW_TTL_MS } from "./entra-oidc.ts";
import { entraConfigFixture, rsaJwk, TEST_ADMIN_OID, TEST_CLIENT, TEST_ISSUER, TEST_TENANT } from "./testing/entra-test-fixtures.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function harness(overrides: { metadata?: Record<string, unknown>; tokenStatus?: number; tokenBody?: unknown } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-entra-oidc-")); dirs.push(dir);
  const config = entraConfigFixture(dir);
  const signing = await rsaJwk();
  const calls = { discovery: 0, jwks: 0, token: 0 };
  let assertion: Record<string, unknown> | null = null;
  let assertionHeader: Record<string, unknown> | null = null;
  let tokenForm: URLSearchParams | null = null;
  let idToken = "";
  let challenge = "";
  const metadata = {
    issuer: TEST_ISSUER,
    authorization_endpoint: `https://login.microsoftonline.com/${TEST_TENANT}/oauth2/v2.0/authorize`,
    token_endpoint: `https://login.microsoftonline.com/${TEST_TENANT}/oauth2/v2.0/token`,
    jwks_uri: `https://login.microsoftonline.com/${TEST_TENANT}/discovery/v2.0/keys`,
    ...overrides.metadata,
  };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/.well-known/openid-configuration")) { calls.discovery += 1; return Response.json(metadata); }
    if (url.endsWith("/discovery/v2.0/keys")) { calls.jwks += 1; return Response.json({ keys: [signing.jwk] }); }
    if (url.endsWith("/oauth2/v2.0/token")) {
      calls.token += 1;
      tokenForm = new URLSearchParams(String(init?.body));
      const encoded = tokenForm.get("client_assertion")!;
      assertionHeader = JSON.parse(Buffer.from(encoded.split(".")[0]!, "base64url").toString());
      assertion = (await jwtVerify(encoded, config.certificate.publicKey, { algorithms: ["RS256"], audience: `https://login.microsoftonline.com/${TEST_TENANT}/oauth2/v2.0/token` })).payload;
      if (createHash("sha256").update(tokenForm.get("code_verifier")!).digest("base64url") !== challenge) return Response.json({ error: "bad_pkce" }, { status: 400 });
      if (overrides.tokenStatus) return Response.json(overrides.tokenBody ?? { error: "denied" }, { status: overrides.tokenStatus });
      return Response.json(overrides.tokenBody ?? { id_token: idToken, access_token: "must-not-be-used", refresh_token: "must-not-be-used" });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const oidc = new EntraOidc({ config, fetchImpl });
  async function begin() {
    const started = await oidc.start("test-source");
    const authorization = new URL(started.authorizationUrl);
    challenge = authorization.searchParams.get("code_challenge")!;
    const nonce = authorization.searchParams.get("nonce")!;
    idToken = await new SignJWT({ tid: TEST_TENANT, oid: TEST_ADMIN_OID, nonce, azp: TEST_CLIENT, email: "owner@example.com", groups: ["ordinary-group"], roles: ["OpenMausBot.Admin", "Directory.Readers"] })
      .setProtectedHeader({ alg: "RS256", kid: signing.jwk.kid }).setIssuer(TEST_ISSUER).setAudience(TEST_CLIENT)
      .setIssuedAt().setNotBefore(Math.floor(Date.now() / 1000) - 1).setExpirationTime("5m").sign(signing.privateKey);
    return { started, authorization };
  }
  async function callback() {
    const { started, authorization } = await begin();
    return oidc.callback(new URL(`${config.callbackUrl}?code=fake-code&state=${encodeURIComponent(authorization.searchParams.get("state")!)}`), started.flowCookie, "test-source");
  }
  return { config, signing, oidc, calls, begin, callback, setIdToken: (value: string) => { idToken = value; }, get assertion() { return assertion; }, get assertionHeader() { return assertionHeader; }, get tokenForm() { return tokenForm; } };
}

describe("Entra discovery, Code+S256 and certificate assertions", () => {
  it("uses fixed authorization parameters and a verified short-lived certificate assertion", async () => {
    const h = await harness();
    const result = await h.callback();
    expect(result.user).toMatchObject({ oid: TEST_ADMIN_OID, email: "owner@example.com", role: "admin" });
    const { started, authorization } = await h.begin();
    expect(started.flowCookie).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(authorization.searchParams.get("response_type")).toBe("code");
    expect(authorization.searchParams.get("redirect_uri")).toBe(h.config.callbackUrl);
    expect(authorization.searchParams.get("scope")).toBe("openid profile email");
    expect(authorization.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorization.searchParams.has("offline_access")).toBe(false);
    expect(h.tokenForm!.get("client_secret")).toBeNull();
    expect(h.tokenForm!.get("client_assertion_type")).toBe("urn:ietf:params:oauth:client-assertion-type:jwt-bearer");
    expect(h.assertion).toMatchObject({ iss: TEST_CLIENT, sub: TEST_CLIENT, aud: `https://login.microsoftonline.com/${TEST_TENANT}/oauth2/v2.0/token` });
    expect(h.assertionHeader).toMatchObject({ alg: "RS256", typ: "JWT", x5t: h.config.x5t });
    expect(Number(h.assertion!.exp) - Number(h.assertion!.iat)).toBeLessThanOrEqual(300);
    expect(h.assertion!.jti).toBeTypeOf("string");
  });

  it("caches discovery and JWKS and refuses hostile or mismatched metadata", async () => {
    const h = await harness();
    await h.callback(); await h.callback();
    expect(h.calls.discovery).toBe(1);
    expect(h.calls.jwks).toBe(1);
    for (const metadata of [
      { issuer: `${TEST_ISSUER}/` },
      { authorization_endpoint: "https://attacker.example/authorize" },
      { token_endpoint: `https://login.microsoftonline.com/other/oauth2/v2.0/token` },
      { jwks_uri: "http://login.microsoftonline.com/keys" },
    ]) {
      const bad = await harness({ metadata });
      await expect(bad.callback()).rejects.toMatchObject({ kind: "validation" });
    }
  });

  it("refreshes once for an unknown kid and accepts signing-key rotation", async () => {
    const h = await harness();
    const rotated = await rsaJwk("rotated");
    const originalFetch = (h.oidc as unknown as { fetchImpl: typeof fetch }).fetchImpl;
    let jwksCalls = 0;
    (h.oidc as unknown as { fetchImpl: typeof fetch }).fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/discovery/v2.0/keys")) {
        jwksCalls += 1;
        return Response.json({ keys: [jwksCalls === 1 ? h.signing.jwk : rotated.jwk] });
      }
      return originalFetch(input, init);
    }) as typeof fetch;
    const { started, authorization } = await h.begin();
    h.setIdToken(await new SignJWT({ tid: TEST_TENANT, oid: TEST_ADMIN_OID, nonce: authorization.searchParams.get("nonce")!, roles: ["OpenMausBot.Admin"] })
      .setProtectedHeader({ alg: "RS256", kid: "rotated" }).setIssuer(TEST_ISSUER).setAudience(TEST_CLIENT).setIssuedAt()
      .setNotBefore(Math.floor(Date.now() / 1000) - 1).setExpirationTime("5m").sign(rotated.privateKey));
    await expect(h.oidc.callback(new URL(`${h.config.callbackUrl}?code=code&state=${authorization.searchParams.get("state")}`), started.flowCookie, "test-source")).resolves.toMatchObject({ user: { role: "admin" } });
    expect(jwksCalls).toBe(2);
  });

  it("rejects malformed or unavailable JWKS and an unknown kid after one refresh", async () => {
    for (const mode of ["malformed", "outage", "unknown"] as const) {
      const h = await harness();
      const originalFetch = (h.oidc as unknown as { fetchImpl: typeof fetch }).fetchImpl;
      let jwks = 0;
      (h.oidc as unknown as { fetchImpl: typeof fetch }).fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith("/discovery/v2.0/keys")) {
          jwks += 1;
          if (mode === "malformed") return Response.json({ keys: [{ kty: "RSA", kid: "duplicate" }, { kty: "RSA", kid: "duplicate" }] });
          if (mode === "outage") return new Response("unavailable", { status: 503 });
        }
        return originalFetch(input, init);
      }) as typeof fetch;
      const { started, authorization } = await h.begin();
      if (mode === "unknown") h.setIdToken(await new SignJWT({ tid: TEST_TENANT, oid: TEST_ADMIN_OID, nonce: authorization.searchParams.get("nonce") }).setProtectedHeader({ alg: "RS256", kid: "unknown" }).setIssuer(TEST_ISSUER).setAudience(TEST_CLIENT).setIssuedAt().setNotBefore(Math.floor(Date.now() / 1000)).setExpirationTime("5m").sign(h.signing.privateKey));
      await expect(h.oidc.callback(new URL(`${h.config.callbackUrl}?code=code&state=${authorization.searchParams.get("state")}`), started.flowCookie, "test-source")).rejects.toBeInstanceOf(EntraOidcError);
      expect(jwks).toBe(mode === "unknown" ? 2 : 1);
    }
  });

  it("rechecks certificate validity before signing a later assertion", async () => {
    const h = await harness();
    const { started, authorization } = await h.begin();
    const clock = Date.now();
    h.config.certificate = { validFrom: new Date(clock - 1_000).toISOString(), validTo: new Date(clock + 1_000).toISOString() } as typeof h.config.certificate;
    (h.oidc as unknown as { now: () => number }).now = () => clock + 2_000;
    await expect(h.oidc.callback(new URL(`${h.config.callbackUrl}?code=code&state=${authorization.searchParams.get("state")}`), started.flowCookie, "test-source")).rejects.toMatchObject({ kind: "validation" });
    expect(h.calls.token).toBe(0);
  });

  it("rejects token endpoint failures and malformed token responses without a local identity", async () => {
    for (const options of [{ tokenStatus: 400 }, { tokenBody: { access_token: "only" } }]) {
      const h = await harness(options);
      await expect(h.callback()).rejects.toBeInstanceOf(EntraOidcError);
    }
  });
});

describe("flow replay and ID-token validation", () => {
  it("keeps the per-source start limit without requiring callback source equality", async () => {
    const h = await harness();
    for (let index = 0; index < 10; index += 1) await h.oidc.start("limited-source");
    await expect(h.oidc.start("limited-source")).rejects.toMatchObject({ kind: "flow" });
    await expect(h.oidc.start("other-source")).resolves.toMatchObject({ flowCookie: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
  });

  it.each([
    { subreason: "cookie_missing", cookie: () => undefined, source: "test-source", query: (state: string) => `code=code&state=${state}` },
    { subreason: "cookie_shape", cookie: () => "not-a-flow-cookie", source: "test-source", query: (state: string) => `code=code&state=${state}` },
    { subreason: "duplicate_parameter", cookie: (value: string) => value, source: "test-source", query: (state: string) => `code=code&code=other&state=${state}` },
    { subreason: "provider_error", cookie: (value: string) => value, source: "test-source", query: (state: string) => `error=access_denied&state=${state}` },
    { subreason: "callback_shape", cookie: (value: string) => value, source: "test-source", query: () => "code=code&state=bad-state" },
    { subreason: "flow_not_found", cookie: () => "a".repeat(43), source: "test-source", query: (state: string) => `code=code&state=${state}` },
    { subreason: "flow_expired", cookie: (value: string) => value, source: "test-source", query: (state: string) => `code=code&state=${state}`, expired: true },
    { subreason: "state_mismatch", cookie: (value: string) => value, source: "test-source", query: () => `code=code&state=${"a".repeat(43)}` },
  ])("classifies $subreason without exchanging the code", async ({ subreason, cookie, source, query, expired }) => {
    const h = await harness();
    const { started, authorization } = await h.begin();
    if (expired) {
      const clock = Date.now();
      (h.oidc as unknown as { now: () => number }).now = () => clock + ENTRA_FLOW_TTL_MS + 1;
    }
    const error = await h.oidc.callback(new URL(`${h.config.callbackUrl}?${query(authorization.searchParams.get("state")!)}`), cookie(started.flowCookie), source).catch(value => value);
    expect(error).toMatchObject({ kind: "flow", flowDiagnostic: { subreason } });
    expect(h.calls.token).toBe(0);
  });

  it("accepts and ignores session_state", async () => {
    const h = await harness();
    const { started, authorization } = await h.begin();
    const state = authorization.searchParams.get("state")!;
    await expect(h.oidc.callback(new URL(`${h.config.callbackUrl}?code=code&state=${state}&session_state=fixture-session-state`), started.flowCookie, "test-source")).resolves.toMatchObject({ user: { role: "admin" } });
    expect(h.calls.token).toBe(1);
  });

  it.each(["code", "state", "error", "error_description", "nonce", "client_id", "redirect_uri"] as const)("records only the duplicate parameter name for %s", async parameter => {
    const h = await harness();
    const { started, authorization } = await h.begin();
    const initial = parameter === "code" || parameter === "state" ? "" : `&${parameter}=initial`;
    const url = new URL(`${h.config.callbackUrl}?code=code&state=${authorization.searchParams.get("state")}${initial}`);
    url.searchParams.append(parameter, "sensitive-duplicate-value");
    const error = await h.oidc.callback(url, started.flowCookie, "test-source").catch(value => value);
    expect(error).toMatchObject({ kind: "flow", flowDiagnostic: { subreason: "duplicate_parameter", parameter } });
    expect(JSON.stringify(error.flowDiagnostic)).not.toContain("sensitive-duplicate-value");
    expect(h.calls.token).toBe(0);
  });

  it.each([
    ["AADSTS65001", "AADSTS65001"],
    ["access_denied", "access_denied"],
    ["bad error with secrets", "unrecognized"],
    [`${"A".repeat(65)}`, "unrecognized"],
  ])("bounds provider error diagnostic %s", async (value, expected) => {
    const h = await harness();
    const { started, authorization } = await h.begin();
    const error = await h.oidc.callback(new URL(`${h.config.callbackUrl}?error=${encodeURIComponent(value)}&state=${authorization.searchParams.get("state")}`), started.flowCookie, "test-source").catch(value => value);
    expect(error).toMatchObject({ kind: "flow", flowDiagnostic: { subreason: "provider_error", providerError: expected } });
    expect(h.calls.token).toBe(0);
  });

  it("accepts a changed source while binding state to the cookie and consuming the flow", async () => {
    const h = await harness();
    const { started, authorization } = await h.begin();
    const callback = new URL(`${h.config.callbackUrl}?code=code&state=${authorization.searchParams.get("state")}`);
    await expect(h.oidc.callback(callback, started.flowCookie, "other-source")).resolves.toMatchObject({ user: { oid: TEST_ADMIN_OID, role: "admin" } });
    await expect(h.oidc.callback(callback, started.flowCookie, "other-source")).rejects.toMatchObject({ kind: "flow", flowDiagnostic: { subreason: "flow_not_found" } });
    expect(h.calls.token).toBe(1);
  });

  it("rejects duplicate security parameters, provider errors and expired flows", async () => {
    const h = await harness();
    const { started, authorization } = await h.begin();
    const state = authorization.searchParams.get("state")!;
    for (const query of [`code=code&code=other&state=${state}`, `code=code&state=${state}&state=other`, `error=access_denied&state=${state}`]) {
      await expect(h.oidc.callback(new URL(`${h.config.callbackUrl}?${query}`), started.flowCookie, "test-source")).rejects.toMatchObject({ kind: "flow" });
    }
    const expired = await harness();
    const clock = Date.now();
    const flow = await expired.begin();
    (expired.oidc as unknown as { now: () => number }).now = () => clock + ENTRA_FLOW_TTL_MS + 1;
    await expect(expired.oidc.callback(new URL(`${expired.config.callbackUrl}?code=code&state=${flow.authorization.searchParams.get("state")}`), flow.started.flowCookie, "test-source")).rejects.toMatchObject({ kind: "flow" });
  });

  it.each(["iss", "aud", "azp", "tid", "oid", "nonce", "exp", "iat", "nbf"])("rejects a wrong or missing %s claim", async (claim) => {
    const h = await harness();
    const { started, authorization } = await h.begin();
    const now = Math.floor(Date.now() / 1000);
    const claims: Record<string, unknown> = { iss: TEST_ISSUER, aud: TEST_CLIENT, azp: TEST_CLIENT, tid: TEST_TENANT, oid: TEST_ADMIN_OID, nonce: authorization.searchParams.get("nonce"), roles: ["OpenMausBot.Admin"], iat: now, nbf: now, exp: now + 300 };
    if (claim === "iss") claims.iss = `${TEST_ISSUER}/`;
    else if (claim === "aud") claims.aud = "00000000-0000-4000-8000-000000000000";
    else if (claim === "azp") claims.azp = "00000000-0000-4000-8000-000000000000";
    else if (claim === "tid") claims.tid = "55555555-5555-4555-8555-555555555555";
    else if (claim === "oid") claims.oid = "not-a-uuid";
    else if (claim === "nonce") claims.nonce = "wrong";
    else if (claim === "exp") claims.exp = now - 300;
    else if (claim === "iat") claims.iat = now + 300;
    else if (claim === "nbf") claims.nbf = now + 300;
    const token = await new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: h.signing.jwk.kid }).sign(h.signing.privateKey);
    h.setIdToken(token);
    await expect(h.oidc.callback(new URL(`${h.config.callbackUrl}?code=code&state=${authorization.searchParams.get("state")}`), started.flowCookie, "test-source")).rejects.toMatchObject({ kind: "validation" });
  });

  it("rejects a bad signature and HS256 even with a known kid", async () => {
    for (const alg of ["RS256", "HS256"] as const) {
      const h = await harness();
      const { started, authorization } = await h.begin();
      const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
      const builder = new SignJWT({ tid: TEST_TENANT, oid: TEST_ADMIN_OID, nonce: authorization.searchParams.get("nonce"), roles: ["OpenMausBot.Admin"] })
        .setIssuer(TEST_ISSUER).setAudience(TEST_CLIENT).setIssuedAt().setNotBefore(Math.floor(Date.now() / 1000)).setExpirationTime("5m");
      const token = alg === "RS256"
        ? await builder.setProtectedHeader({ alg, kid: h.signing.jwk.kid }).sign(other.privateKey)
        : await builder.setProtectedHeader({ alg, kid: h.signing.jwk.kid }).sign(Buffer.from("a shared secret that must never verify"));
      h.setIdToken(token);
      await expect(h.oidc.callback(new URL(`${h.config.callbackUrl}?code=code&state=${authorization.searchParams.get("state")}`), started.flowCookie, "test-source")).rejects.toMatchObject({ kind: "validation" });
    }
  });

  it("rejects unsigned tokens and missing required identity/time claims", async () => {
    for (const missing of ["none", "oid", "tid", "nonce", "exp", "iat", "nbf"] as const) {
      const h = await harness();
      const { started, authorization } = await h.begin();
      const now = Math.floor(Date.now() / 1000);
      const claims: Record<string, unknown> = { tid: TEST_TENANT, oid: TEST_ADMIN_OID, nonce: authorization.searchParams.get("nonce"), roles: ["OpenMausBot.Admin"], iat: now, nbf: now, exp: now + 300 };
      if (missing !== "none") delete claims[missing];
      const token = missing === "none"
        ? `${Buffer.from(JSON.stringify({ alg: "none", kid: h.signing.jwk.kid })).toString("base64url")}.${Buffer.from(JSON.stringify({ ...claims, iss: TEST_ISSUER, aud: TEST_CLIENT })).toString("base64url")}.`
        : await new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: h.signing.jwk.kid }).setIssuer(TEST_ISSUER).setAudience(TEST_CLIENT).sign(h.signing.privateKey);
      h.setIdToken(token);
      await expect(h.oidc.callback(new URL(`${h.config.callbackUrl}?code=code&state=${authorization.searchParams.get("state")}`), started.flowCookie, "test-source")).rejects.toMatchObject({ kind: "validation" });
    }
  });

  it("authenticates any exact oid, keeps verified group ids separate from roles and treats other profile claims as display-only", async () => {
    const h = await harness();
    const { started, authorization } = await h.begin();
    h.setIdToken(await new SignJWT({ tid: TEST_TENANT, oid: "55555555-5555-4555-8555-555555555555", nonce: authorization.searchParams.get("nonce"), email: "new@example.com", preferred_username: "upn@example.com", name: "New Person", groups: ["OpenMausBot.Admin", "11111111-1111-4111-8111-111111111111"], roles: ["OpenMausBot.Member"] })
      .setProtectedHeader({ alg: "RS256", kid: h.signing.jwk.kid }).setIssuer(TEST_ISSUER).setAudience(TEST_CLIENT).setIssuedAt().setNotBefore(Math.floor(Date.now() / 1000)).setExpirationTime("5m").sign(h.signing.privateKey));
    await expect(h.oidc.callback(new URL(`${h.config.callbackUrl}?code=code&state=${authorization.searchParams.get("state")}`), started.flowCookie, "test-source")).resolves.toMatchObject({ user: { oid: "55555555-5555-4555-8555-555555555555", email: "new@example.com", role: "member", groups: ["11111111-1111-4111-8111-111111111111"] } });
  });

  it.each([
    ["missing", undefined],
    ["empty", []],
    ["unknown only", ["Directory.Readers"]],
    ["both", ["OpenMausBot.Admin", "OpenMausBot.Member"]],
    ["duplicate admin", ["OpenMausBot.Admin", "OpenMausBot.Admin"]],
    ["legacy names", ["admin"]],
    ["string", "OpenMausBot.Admin"],
    ["object", { role: "OpenMausBot.Admin" }],
    ["non-string entry", ["OpenMausBot.Admin", 7]],
  ])("denies %s roles", async (_name, roles) => {
    const h = await harness();
    const { started, authorization } = await h.begin();
    const claims: Record<string, unknown> = { tid: TEST_TENANT, oid: TEST_ADMIN_OID, nonce: authorization.searchParams.get("nonce") };
    if (roles !== undefined) claims.roles = roles;
    h.setIdToken(await new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: h.signing.jwk.kid }).setIssuer(TEST_ISSUER).setAudience(TEST_CLIENT).setIssuedAt().setNotBefore(Math.floor(Date.now() / 1000)).setExpirationTime("5m").sign(h.signing.privateKey));
    await expect(h.oidc.callback(new URL(`${h.config.callbackUrl}?code=code&state=${authorization.searchParams.get("state")}`), started.flowCookie, "test-source")).rejects.toMatchObject({ kind: "validation" });
  });
});
