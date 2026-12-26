import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRecord } from "../sessions.ts";
import { createAuthSessionRoutes, type AuthSessionRouteDeps } from "./auth-sessions.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

async function serveAuthRoutes(
  deps: AuthSessionRouteDeps,
  authFor: () => RequestAuth = () => ({ kind: "loopback", scopes: ["admin", "client"] }),
): Promise<{ base: string; fellThrough: () => number }> {
  let passes = 0;
  const routes = [createAuthSessionRoutes(deps)];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const handled = await dispatchRoutes(routes, {
      req, res, url, path: url.pathname, method: req.method ?? "GET",
      auth: authFor(), json, readBody,
    });
    if (!handled) {
      passes += 1;
      json(res, 404, { error: "passed" });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, fellThrough: () => passes };
}

function makeDeps(overrides: Omit<Partial<AuthSessionRouteDeps>, "sessions"> & {
  sessions?: Partial<AuthSessionRouteDeps["sessions"]>;
} = {}): AuthSessionRouteDeps {
  const { sessions: sessionOverrides, ...rest } = overrides;
  return {
    sessions: {
      isLive: () => true,
      openPairing: () => ({ id: "p-1", code: "12345678", credential: "cred-1", expiresAt: 1_000 }),
      issueStreamTicket: (id) => ({ ticket: `ticket-${id}`, expiresAt: 2_000 }),
      revoke: vi.fn(() => true),
      openPairings: () => [{ id: "p-1", label: "Phone", scopes: ["client"], expiresAt: 1_000, createdAt: 500 }],
      cancelPairing: () => true,
      list: () => [],
      removeDevice: () => true,
      ...sessionOverrides,
    },
    cookieName: "omb_session",
    publicUrl: () => "https://maus.example",
    serverName: () => "Studio Mac",
    relay: () => null,
    phoneSecretsReady: () => true,
    sessionPersonName: (session) => session.email ?? session.label,
    ...rest,
  };
}

describe("auth session and pairing management routes", () => {
  it("passes on unmatched paths and methods", async () => {
    const { base, fellThrough } = await serveAuthRoutes(makeDeps());
    expect((await fetch(`${base}/api/auth/session`)).status).toBe(404);
    expect((await fetch(`${base}/api/auth/logout`)).status).toBe(404);
    expect(fellThrough()).toBe(2);
  });

  it("issues stream tickets for session auth and returns null ticket for loopback", async () => {
    let auth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
    const { base } = await serveAuthRoutes(makeDeps(), () => auth);

    const loopbackRes = await fetch(`${base}/api/auth/stream-ticket`, { method: "POST" });
    expect(loopbackRes.status).toBe(200);
    expect(await loopbackRes.json()).toEqual({ ticket: null, reason: "loopback needs no ticket" });

    auth = {
      kind: "session",
      via: "cookie",
      scopes: ["client"],
      session: { id: "s-1", label: "Phone" } as SessionRecord,
    };
    const sessionRes = await fetch(`${base}/api/auth/stream-ticket`, { method: "POST" });
    expect(sessionRes.status).toBe(200);
    expect(await sessionRes.json()).toEqual({ ticket: "ticket-s-1", expiresAt: 2_000 });
  });

  it("revokes session on logout when session-authenticated and always clears the session cookie", async () => {
    const revoke = vi.fn(() => true);
    let auth: RequestAuth = {
      kind: "session",
      via: "cookie",
      scopes: ["client"],
      session: { id: "s-1", label: "Browser" } as SessionRecord,
    };
    const { base } = await serveAuthRoutes(makeDeps({ sessions: { revoke } }), () => auth);

    const res1 = await fetch(`${base}/api/auth/logout`, { method: "POST" });
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({ ok: true });
    expect(revoke).toHaveBeenCalledWith("s-1");
    expect(res1.headers.get("set-cookie")).toContain("omb_session=;");

    auth = { kind: "loopback", scopes: ["admin", "client"] };
    const res2 = await fetch(`${base}/api/auth/logout`, { method: "POST" });
    expect(res2.status).toBe(200);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(res2.headers.get("set-cookie")).toContain("omb_session=;");
  });

  it("handles POST, GET, and DELETE /api/auth/pairing", async () => {
    const cancelPairing = vi.fn((id: string) => id === "p-1");
    let withRelay = true;
    const { base } = await serveAuthRoutes(makeDeps({
      relay: () => (withRelay ? { invite: () => null, status: () => ({ state: "connected" } as never) } : null),
      sessions: {
        isLive: () => true,
        openPairing: () => ({ id: "p-2", code: "ABCDEFGH", credential: "cred-2", expiresAt: 9_000 }),
        issueStreamTicket: () => ({ ticket: "t", expiresAt: 1 }),
        revoke: () => true,
        openPairings: () => [{ id: "p-1", label: "Phone", scopes: ["client"], expiresAt: 1_000, createdAt: 500 }],
        cancelPairing,
        list: () => [],
        removeDevice: () => true,
      },
    }));

    const created = await fetch(`${base}/api/auth/pairing`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: "Phone" }),
    });
    expect(created.status).toBe(200);
    expect(await created.json()).toMatchObject({ id: "p-2", code: "ABCD-EFGH", serverName: "Studio Mac" });

    const listedWithRelay = await fetch(`${base}/api/auth/pairing`);
    expect(listedWithRelay.status).toBe(200);
    expect(await listedWithRelay.json()).toEqual({
      pairings: [{ id: "p-1", label: "Phone", scopes: ["client"], expiresAt: 1_000, createdAt: 500 }],
      publicUrl: "https://maus.example",
      relay: { state: "connected" },
    });

    withRelay = false;
    const listedWithoutRelay = await fetch(`${base}/api/auth/pairing`);
    expect(await listedWithoutRelay.json()).toEqual({
      pairings: [{ id: "p-1", label: "Phone", scopes: ["client"], expiresAt: 1_000, createdAt: 500 }],
      publicUrl: "https://maus.example",
    });

    const delOk = await fetch(`${base}/api/auth/pairing/p-1`, { method: "DELETE" });
    expect(delOk.status).toBe(200);
    expect(await delOk.json()).toEqual({ ok: true });

    const delMissing = await fetch(`${base}/api/auth/pairing/unknown`, { method: "DELETE" });
    expect(delMissing.status).toBe(404);
    expect(await delMissing.json()).toEqual({ error: "no such pairing code" });
  });

  it("adds a link to the named admin origin to a code that may change tenants, beside the public one", async () => {
    let auth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
    const { base } = await serveAuthRoutes(makeDeps(), () => auth);
    const links = async (body: object = {}, headers: Record<string, string> = {}) => {
      const { url, adminUrl } = await (await fetch(`${base}/api/auth/pairing`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) })).json() as { url: string; adminUrl?: string };
      return { url, adminUrl };
    };
    const url = "https://maus.example/pair#code=I234-5678";
    expect(await links()).toEqual({ url, adminUrl: undefined });
    vi.stubEnv("OMB_PLATFORM_ADMIN_ORIGIN", "https://admin.example.test/");
    expect(await links()).toEqual({ url, adminUrl: "https://admin.example.test/pair?connect=customers#code=I234-5678" });
    expect(await links({ scopes: ["client"] })).toEqual({ url, adminUrl: undefined });
    auth = { kind: "session", via: "bearer", scopes: ["admin", "client"], session: { id: "s-1", label: "Script" } as SessionRecord };
    const edge = { "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https" };
    expect(await links({}, edge), "asked for away from the server and its admin origin").toEqual({ url, adminUrl: undefined });
    vi.stubEnv("OMB_PLATFORM_ADMIN_ORIGIN", base.replace("http:", "https:"));
    expect(await links({}, edge), "asked for on the admin origin").toEqual({ url, adminUrl: `${base.replace("http:", "https:")}/pair?connect=customers#code=I234-5678` });
    vi.stubEnv("OMB_PLATFORM_ADMIN_ORIGIN", "http://admin.internal:8798");
    auth = { kind: "loopback", scopes: ["admin", "client"] };
    expect(await links(), "never a link whose cookie a bot's program could be sent").toEqual({ url, adminUrl: undefined });
  });

  it("lists sessions and clears cookie only when revoking the current session", async () => {
    const listed = [{ id: "s-1", label: "Mine", personName: "ada@acme.test" }];
    const list = vi.fn((nameOf: (session: SessionRecord) => string) => {
      nameOf({ id: "s-1", label: "Mine", email: "ada@acme.test" } as SessionRecord);
      return listed as never;
    });
    const removeDevice = vi.fn((id: string) => id === "s-1" || id === "s-2");
    let auth: RequestAuth = {
      kind: "session",
      via: "cookie",
      scopes: ["admin", "client"],
      session: { id: "s-1", label: "Mine" } as SessionRecord,
    };
    const { base } = await serveAuthRoutes(makeDeps({
      sessions: {
        isLive: () => true,
        openPairing: () => ({ id: "p", code: "12345678", credential: "c", expiresAt: 1 }),
        issueStreamTicket: () => ({ ticket: "t", expiresAt: 1 }),
        revoke: () => true,
        openPairings: () => [],
        cancelPairing: () => false,
        list,
        removeDevice,
      },
    }), () => auth);

    const getRes = await fetch(`${base}/api/auth/sessions`);
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({ sessions: listed, current: "s-1" });

    const delOther = await fetch(`${base}/api/auth/sessions/s-2`, { method: "DELETE" });
    expect(delOther.status).toBe(200);
    expect(delOther.headers.get("set-cookie")).toBeNull();

    const delSelf = await fetch(`${base}/api/auth/sessions/s-1`, { method: "DELETE" });
    expect(delSelf.status).toBe(200);
    expect(delSelf.headers.get("set-cookie")).toContain("omb_session=;");

    auth = { kind: "loopback", scopes: ["admin", "client"] };
    const getLoopback = await fetch(`${base}/api/auth/sessions`);
    expect(await getLoopback.json()).toEqual({ sessions: listed, current: null });

    const delMissing = await fetch(`${base}/api/auth/sessions/missing`, { method: "DELETE" });
    expect(delMissing.status).toBe(404);
    expect(await delMissing.json()).toEqual({ error: "no such session" });
  });
});
