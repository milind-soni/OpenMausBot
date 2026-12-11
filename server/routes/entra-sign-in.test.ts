import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { EntraOidc, EntraOidcError } from "../entra-oidc.ts";
import { SessionRegistry } from "../sessions.ts";
import { entraSignInRoute } from "./entra-sign-in.ts";
import { TEST_ADMIN_OID, TEST_ISSUER, TEST_TENANT } from "../testing/entra-test-fixtures.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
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
  const sessions = new SessionRegistry({ file: join(dir, "sessions.json"), entraRoster: () => ({ email: "owner@example.com", role: "admin" }) });
  return { dir, sessions };
}
const user = { issuer: TEST_ISSUER, tid: TEST_TENANT, oid: TEST_ADMIN_OID, email: "owner@example.com", role: "admin" as const };

describe("public Entra routes", () => {
  it("returns 404 when disabled", async () => {
    const h = fixture(), r = response();
    expect(await entraSignInRoute({ entra: null, sessions: h.sessions, cookieName: "session", dataDir: h.dir }, request("/api/auth/entra/start"), r.res, new URL("https://app.example.com/api/auth/entra/start"))).toBe(true);
    expect(r.status()).toBe(404);
  });

  it("redirects to Microsoft with only a secure host flow cookie", async () => {
    const h = fixture(), r = response();
    const entra = { start: async () => ({ authorizationUrl: "https://login.microsoftonline.com/authorize?state=hidden", flowCookie: "a".repeat(43), expiresAt: Date.now() + 600_000 }) } as unknown as EntraOidc;
    await entraSignInRoute({ entra, sessions: h.sessions, cookieName: "session", dataDir: h.dir }, request("/api/auth/entra/start"), r.res, new URL("https://app.example.com/api/auth/entra/start"));
    expect(r.status()).toBe(303);
    expect(r.headers.get("set-cookie")).toBe(`__Host-omb_entra_flow=${"a".repeat(43)}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=600`);
    expect(r.headers.get("cache-control")).toBe("no-store");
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

  it.each(["flow", "provider", "validation", "unmapped"] as const)("returns an accessible generic %s failure", async kind => {
    const h = fixture(), r = response();
    const entra = { callback: async () => { throw new EntraOidcError(kind); } } as unknown as EntraOidc;
    await entraSignInRoute({ entra, sessions: h.sessions, cookieName: "session", dataDir: h.dir }, request("/api/auth/entra/callback?code=do-not-leak"), r.res, new URL("https://app.example.com/api/auth/entra/callback?code=do-not-leak"));
    expect(r.status()).toBe(kind === "provider" ? 502 : kind === "unmapped" ? 403 : 401);
    expect(r.body()).toContain('role="alert"');
    expect(r.body()).not.toContain("do-not-leak");
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    expect(r.headers.get("set-cookie")).toContain("Max-Age=0");
  });
});
