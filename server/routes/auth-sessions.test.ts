import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { Scope, SessionRecord } from "../sessions.ts";
import { createAuthSessionRoutes, type AuthSessionRouteDeps } from "./auth-sessions.ts";
import { PAIR_EXTENSION_PATH, pairExtensionRoute } from "./pair-extension.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];

afterEach(async () => {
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

  it("validates RBAC roles on POST /api/auth/pairing and fails closed when roles store is absent", async () => {
    const roleMap: Record<string, Scope[]> = {
      admin: ["admin", "client"],
      shop: ["client"],
    };
    const openPairing = vi.fn(() => ({ id: "p-role", code: "ABCDEFGHJKLM", credential: "cred-role", expiresAt: 9_000 }));
    const { base } = await serveAuthRoutes(makeDeps({
      roles: { scopesFor: (name) => roleMap[name] ?? null },
      sessions: { openPairing },
    }));

    const unknownRes = await fetch(`${base}/api/auth/pairing`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "ghost" }),
    });
    expect(unknownRes.status).toBe(400);
    expect(await unknownRes.json()).toEqual({ error: "unknown role: ghost" });
    expect(openPairing).not.toHaveBeenCalled();

    const adminClientRes = await fetch(`${base}/api/auth/pairing`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "admin", scopes: ["client"] }),
    });
    expect(adminClientRes.status).toBe(400);
    expect(await adminClientRes.json()).toMatchObject({ error: expect.stringContaining('role "admin"') });
    expect(openPairing).not.toHaveBeenCalled();

    const validRes = await fetch(`${base}/api/auth/pairing`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "shop", label: "Kiosk" }),
    });
    expect(validRes.status).toBe(200);
    expect(await validRes.json()).toMatchObject({
      id: "p-role",
      role: "shop",
      code: "ABCD-EFGH-JKLM",
    });
    expect(openPairing).toHaveBeenCalledWith(expect.objectContaining({
      role: "shop",
      label: "Kiosk",
      scopes: ["client"],
    }));

    const openPairingNoRoles = vi.fn(() => ({ id: "p-nope", code: "ABCDEFGHJKLM", credential: "cred-nope", expiresAt: 9_000 }));
    const { base: noRolesBase } = await serveAuthRoutes(makeDeps({
      sessions: { openPairing: openPairingNoRoles },
    }));
    const noRolesRes = await fetch(`${noRolesBase}/api/auth/pairing`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "shop" }),
    });
    expect(noRolesRes.status).toBe(503);
    expect(await noRolesRes.json()).toEqual({ error: "role store is unavailable" });
    expect(openPairingNoRoles).not.toHaveBeenCalled();
  });

  it("blocks non-admin RBAC sessions on GET and POST /pair/extension while allowing admin sessions", async () => {
    const extensionId = "a".repeat(32);
    const installation = `mbx_${"A".repeat(22)}`;
    const challenge = createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url");
    let currentSession: SessionRecord = {
      id: "s-shop",
      tokenHash: "0".repeat(64),
      label: "Shop Browser",
      scopes: ["client"],
      role: "shop",
      createdAt: 0,
      lastSeenAt: 0,
      expiresAt: Date.now() + 60_000,
    };
    const openPairing = vi.fn(() => ({ id: "p-ext", code: "123456789012", credential: "cred-ext", expiresAt: Date.now() + 60_000 }));

    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
      const handled = await pairExtensionRoute({
        sessions: { authenticate: () => currentSession, openPairing },
        cookieName: "omb_session",
        extensionOrigins: () => new Set([`chrome-extension://${extensionId}`]),
        refusal: () => null,
        serverName: () => "Studio Mac",
      }, req, res, url);
      if (!handled) json(res, 404, { error: "passed" });
    });
    servers.push(server);
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const query = new URLSearchParams({ challenge, id: extensionId, installation });
    const formBody = new URLSearchParams({ challenge, id: extensionId, installation, answer: "connect" }).toString();

    const shopGet = await fetch(`${base}${PAIR_EXTENSION_PATH}?${query}`, {
      headers: { cookie: "omb_session=tok" },
    });
    expect(shopGet.status).toBe(403);
    expect(await shopGet.text()).toContain("Role-scoped sessions cannot pair a browser extension.");

    const shopPost = await fetch(`${base}${PAIR_EXTENSION_PATH}`, {
      method: "POST",
      headers: {
        origin: base,
        cookie: "omb_session=tok",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: formBody,
    });
    expect(shopPost.status).toBe(403);
    expect(await shopPost.json()).toEqual({ error: "Role-scoped sessions cannot pair a browser extension." });
    expect(openPairing).not.toHaveBeenCalled();

    for (const adminSession of [
      { ...currentSession, id: "s-unscoped", scopes: ["admin", "client"] as Scope[], role: undefined },
      { ...currentSession, id: "s-admin-role", scopes: ["admin", "client"] as Scope[], role: "admin" },
    ]) {
      currentSession = adminSession;
      openPairing.mockClear();

      const adminGet = await fetch(`${base}${PAIR_EXTENSION_PATH}?${query}`, {
        headers: { cookie: "omb_session=tok" },
      });
      expect(adminGet.status).toBe(200);
      expect(await adminGet.text()).toContain("Connect MausBot?");

      const adminPost = await fetch(`${base}${PAIR_EXTENSION_PATH}`, {
        method: "POST",
        headers: {
          origin: base,
          cookie: "omb_session=tok",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: formBody,
      });
      expect(adminPost.status).toBe(200);
      expect(await adminPost.text()).toContain("#code=cred-ext");
      expect(openPairing).toHaveBeenCalledTimes(1);
    }
  });
});
