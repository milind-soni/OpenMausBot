import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EntraOidc, EntraOidcError, type EntraFlowDiagnostic } from "../entra-oidc.ts";
import { SessionRegistry } from "../sessions.ts";
import { entraSignInRoute, type EntraSignInRouteDeps } from "./entra-sign-in.ts";
import { TEST_ADMIN_OID, TEST_ISSUER, TEST_TENANT } from "../testing/entra-test-fixtures.ts";

const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function response() {
  const headers = new Map<string, unknown>();
  let body = "", status = 0;
  const res = {
    setHeader: (name: string, value: unknown) => { headers.set(name.toLowerCase(), value); },
    writeHead: (code: number, values?: Record<string, unknown>) => { status = code; for (const [name, value] of Object.entries(values ?? {})) headers.set(name.toLowerCase(), value); return res; },
    end: (value = "") => { body += value; return res; },
  } as unknown as ServerResponse;
  return { res, headers, body: () => body, status: () => status };
}
function request(url: string, cookie?: string): IncomingMessage {
  return { method: "GET", url, headers: { host: "app.example.com", "user-agent": "Test Browser", ...(cookie ? { cookie } : {}) }, socket: { remoteAddress: "192.0.2.1" } } as IncomingMessage;
}
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "omb-entra-route-")); dirs.push(dir);
  const sessions = new SessionRegistry({ file: join(dir, "sessions.json") });
  return { dir, sessions };
}
const user = { issuer: TEST_ISSUER, tid: TEST_TENANT, oid: TEST_ADMIN_OID, email: "owner@example.com", role: "admin" as const };

describe("public Entra routes", () => {
  it("returns 404 when disabled", async () => {
    const h = fixture(), r = response();
    expect(await entraSignInRoute({ entra: null, sessions: h.sessions, cookieName: "session", dataDir: h.dir }, request("/api/auth/entra/start"), r.res, new URL("https://app.example.com/api/auth/entra/start"))).toBe(true);
    expect(r.status()).toBe(404);
  });

  it("redirects to Microsoft with only a secure host flow cookie and a durable redacted start", async () => {
    const h = fixture(), r = response();
    let row: Record<string, unknown> | undefined;
    const writeAudit: NonNullable<EntraSignInRouteDeps["writeAudit"]> = async (_dataDir, value) => { row = value; };
    const entra = { start: async () => ({ authorizationUrl: "https://login.microsoftonline.com/authorize?state=hidden", flowCookie: "a".repeat(43), expiresAt: Date.now() + 600_000 }) } as unknown as EntraOidc;
    await entraSignInRoute({ entra, sessions: h.sessions, cookieName: "session", dataDir: h.dir, podIdentity: "fixture-pod", writeAudit }, request("/api/auth/entra/start"), r.res, new URL("https://app.example.com/api/auth/entra/start"));
    expect(r.status()).toBe(303);
    expect(r.headers.get("set-cookie")).toBe(`__Host-omb_entra_flow=${"a".repeat(43)}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=600`);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(row).toMatchObject({ category: "session", action: "session.entra_start", after: { outcome: "start", route: "/api/auth/entra/start", podIdentity: "fixture-pod", sourceFingerprint: expect.stringMatching(/^[A-Za-z0-9_-]{12}$/), sourceHops: 0 } });
    expect(JSON.stringify(row)).not.toContain("192.0.2.1");
  });

  it("uses matching fingerprints for one source and different fingerprints for a changed source", async () => {
    const h = fixture();
    const rows: Record<string, unknown>[] = [];
    const writeAudit: NonNullable<EntraSignInRouteDeps["writeAudit"]> = async (_dataDir, value) => { rows.push(value); };
    const entra = {
      start: async () => ({ authorizationUrl: "https://login.microsoftonline.com/authorize", flowCookie: "a".repeat(43), expiresAt: Date.now() + 600_000 }),
      callback: async () => { throw new EntraOidcError("flow", { subreason: "state_mismatch" }); },
    } as unknown as EntraOidc;
    const deps = { entra, sessions: h.sessions, cookieName: "session", dataDir: h.dir, writeAudit };
    await entraSignInRoute(deps, request("/api/auth/entra/start"), response().res, new URL("https://app.example.com/api/auth/entra/start"));
    await entraSignInRoute(deps, request("/api/auth/entra/callback"), response().res, new URL("https://app.example.com/api/auth/entra/callback"));
    const changed = request("/api/auth/entra/callback");
    changed.socket = { remoteAddress: "192.0.2.2" } as IncomingMessage["socket"];
    await entraSignInRoute(deps, changed, response().res, new URL("https://app.example.com/api/auth/entra/callback"));
    const fingerprints = rows.map(row => (row.after as { sourceFingerprint: string }).sourceFingerprint);
    expect(fingerprints[1]).toBe(fingerprints[0]);
    expect(fingerprints[2]).not.toBe(fingerprints[0]);
  });

  it("sets a fixed local cookie and redirects only to / without exposing claims or tokens", async () => {
    const h = fixture(), r = response();
    const entra = { callback: async () => ({ user }) } as unknown as EntraOidc;
    await entraSignInRoute({ entra, sessions: h.sessions, cookieName: "session", dataDir: h.dir }, request("/api/auth/entra/callback?code=secret&state=secret", `__Host-omb_entra_flow=${"a".repeat(43)}`), r.res, new URL("https://app.example.com/api/auth/entra/callback?code=secret&state=secret"));
    expect(r.status()).toBe(303);
    expect(r.headers.get("location")).toBe("/");
    const cookies = r.headers.get("set-cookie") as string[];
    expect(cookies[1]).toMatch(/session=omb_sess_.*HttpOnly.*SameSite=Lax.*Max-Age=28(799|800).*Secure/);
    expect(r.body()).not.toContain("secret");
  });

  it.each([
    { subreason: "cookie_missing" },
    { subreason: "cookie_shape" },
    { subreason: "duplicate_parameter", parameter: "code" },
    { subreason: "provider_error", providerError: "access_denied" },
    { subreason: "callback_shape" },
    { subreason: "flow_not_found" },
    { subreason: "flow_expired" },
    { subreason: "source_mismatch", sourceEqual: false as const },
    { subreason: "state_mismatch" },
  ] satisfies EntraFlowDiagnostic[])("durably records $subreason before the unchanged generic response", async flowDiagnostic => {
    const h = fixture(), r = response();
    let audited = false;
    let row: Record<string, unknown> | undefined;
    const writeAudit: NonNullable<EntraSignInRouteDeps["writeAudit"]> = async (_dataDir, value) => {
      await new Promise(resolve => setTimeout(resolve, 1));
      row = value;
      audited = true;
    };
    const end = r.res.end.bind(r.res);
    r.res.end = ((value?: string) => { expect(audited).toBe(true); return end(value); }) as ServerResponse["end"];
    const entra = { callback: async () => { throw new EntraOidcError("flow", flowDiagnostic); } } as unknown as EntraOidc;
    await entraSignInRoute({ entra, sessions: h.sessions, cookieName: "session", dataDir: h.dir, podIdentity: "fixture-pod", writeAudit }, request("/api/auth/entra/callback?code=raw-code&state=raw-state", `__Host-omb_entra_flow=${"a".repeat(43)}`), r.res, new URL("https://app.example.com/api/auth/entra/callback?code=raw-code&state=raw-state"));
    expect(r.status()).toBe(401);
    expect(r.body()).toBe('<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>Microsoft sign-in</title><main><h1>Microsoft sign-in</h1><p role="alert">This Microsoft sign-in expired, was already used, or was denied. Start again.</p><p><a href="/">Return to OpenMausBot</a></p></main></html>');
    expect(row).toMatchObject({ category: "session", action: "session.entra_flow", after: { outcome: "flow", route: "/api/auth/entra/callback", podIdentity: "fixture-pod", ...flowDiagnostic } });
    expect(row?.after).toMatchObject({ requestId: expect.stringMatching(/^[0-9a-f-]{36}$/), sourceFingerprint: expect.stringMatching(/^[A-Za-z0-9_-]{12}$/), sourceHops: 0 });
    expect(JSON.stringify(row)).not.toMatch(/raw-code|raw-state|192\.0\.2\.1|a{43}/);
  });

  it("persists a timestamped redacted diagnostic before responding", async () => {
    const h = fixture(), r = response();
    const entra = { callback: async () => { throw new EntraOidcError("flow", { subreason: "cookie_missing" }); } } as unknown as EntraOidc;
    const query = "code=raw-code&state=raw-state&error_description=raw-description&nonce=raw-nonce&code_verifier=raw-pkce&client_assertion=raw-assertion&access_token=raw-token";
    const req = request(`/api/auth/entra/callback?${query}`, `__Host-omb_entra_flow=${"b".repeat(43)}`);
    req.headers["x-forwarded-for"] = "198.51.100.8";
    await entraSignInRoute({ entra, sessions: h.sessions, cookieName: "session", dataDir: h.dir, podIdentity: "fixture-pod" }, req, r.res, new URL(`https://app.example.com/api/auth/entra/callback?${query}`));
    const directory = join(h.dir, "admin-activity");
    const text = readdirSync(directory).map(file => readFileSync(join(directory, file), "utf8")).join("");
    const row = JSON.parse(text.trim());
    expect(row).toMatchObject({ category: "session", action: "session.entra_flow", after: { outcome: "flow", subreason: "cookie_missing", route: "/api/auth/entra/callback", podIdentity: "fixture-pod" } });
    expect(Date.parse(row.at)).not.toBeNaN();
    expect(text).not.toMatch(/raw-code|raw-state|raw-description|raw-nonce|raw-pkce|raw-assertion|raw-token|192\.0\.2\.1|198\.51\.100\.8|b{43}/);
    expect(r.body()).not.toMatch(/raw-code|raw-state|raw-description|raw-nonce|raw-pkce|raw-assertion|raw-token|192\.0\.2\.1|198\.51\.100\.8|b{43}/);
  });

  it("preserves the public failure and logs only a safe operational error when durable audit fails", async () => {
    const h = fixture(), r = response();
    const operational = vi.spyOn(console, "error").mockImplementation(() => {});
    const entra = { callback: async () => { throw new EntraOidcError("flow", { subreason: "state_mismatch" }); } } as unknown as EntraOidc;
    await entraSignInRoute({ entra, sessions: h.sessions, cookieName: "session", dataDir: h.dir, writeAudit: async () => { throw new Error("raw-code raw-state cookie secret 192.0.2.1"); } }, request("/api/auth/entra/callback?code=raw-code&state=raw-state"), r.res, new URL("https://app.example.com/api/auth/entra/callback?code=raw-code&state=raw-state"));
    expect(r.status()).toBe(401);
    expect(r.body()).toContain("This Microsoft sign-in expired, was already used, or was denied. Start again.");
    expect(operational).toHaveBeenCalledExactlyOnceWith("entra sign-in: durable diagnostic audit failed");
    expect(JSON.stringify(operational.mock.calls)).not.toMatch(/raw-code|raw-state|cookie secret|192\.0\.2\.1/);
    operational.mockRestore();
  });

  it.each(["flow", "provider", "validation"] as const)("returns an accessible generic %s failure", async kind => {
    const h = fixture(), r = response();
    const entra = { callback: async () => { throw new EntraOidcError(kind); } } as unknown as EntraOidc;
    await entraSignInRoute({ entra, sessions: h.sessions, cookieName: "session", dataDir: h.dir }, request("/api/auth/entra/callback?code=do-not-leak"), r.res, new URL("https://app.example.com/api/auth/entra/callback?code=do-not-leak"));
    expect(r.status()).toBe(kind === "provider" ? 502 : 401);
    const message = {
      flow: "This Microsoft sign-in expired, was already used, or was denied. Start again.",
      provider: "Microsoft sign-in is temporarily unavailable. Your existing local sessions are unchanged.",
      validation: "Microsoft sign-in could not be validated. Start again or contact your administrator.",
    }[kind];
    expect(r.body()).toBe(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>Microsoft sign-in</title><main><h1>Microsoft sign-in</h1><p role="alert">${message}</p><p><a href="/">Return to OpenMausBot</a></p></main></html>`);
    expect(r.body()).not.toContain("do-not-leak");
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    expect(r.headers.get("set-cookie")).toContain("Max-Age=0");
  });
});
