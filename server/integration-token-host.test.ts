import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { json, readBody } from "./harness/http.ts";
import { createIntegrationTokenHost } from "./integration-token-host.ts";
import { IntegrationTokenManager } from "./integration-tokens.ts";
import { requiredScope, type RequestAuth } from "./request-auth.ts";
import { dispatchRoutes } from "./routes/table.ts";
import type { AdminActionRow } from "./admin-activity.ts";
import type { Store } from "./store.ts";

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeStore(ids = ["b1", "b2"]) {
  const bots = new Set(ids);
  const listeners = new Set<(change: { type: "bot.deleted"; botId: string }) => void>();
  return {
    store: {
      bot: (id: string) => bots.has(id) ? { id, name: `Bot ${id}` } : undefined,
      botByThread: () => null,
      tasks: () => [],
      taskByThread: () => undefined,
      messagesFor: () => [],
      activeLeaf: () => null,
      onChange: (listener: (change: { type: "bot.deleted"; botId: string }) => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    } as unknown as Pick<Store, "bot" | "botByThread" | "tasks" | "taskByThread" | "messagesFor" | "activeLeaf" | "onChange">,
    removeBot(id: string) {
      bots.delete(id);
      for (const listener of listeners) listener({ type: "bot.deleted", botId: id });
    },
  };
}

async function harness(ids = ["b1", "b2"]) {
  const dir = mkdtempSync(join(tmpdir(), "omb-integration-host-"));
  dirs.push(dir);
  let now = 1_700_000_000_000;
  const clock = () => now;
  const store = fakeStore(ids);
  const file = join(dir, "integration-tokens.json");
  const manager = new IntegrationTokenManager({ file, now: clock });
  const recorded: Array<{ auth: RequestAuth; row: Omit<AdminActionRow, "at" | "actor"> }> = [];
  const host = createIntegrationTokenHost({ store: store.store, manager, now: clock, record: (auth, row) => { recorded.push({ auth, row }); } });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (await host.handle(req, res, url)) return;
    const auth: RequestAuth = req.headers["x-test-client"] === "1"
      ? { kind: "loopback", scopes: ["client"] }
      : { kind: "loopback", scopes: ["admin", "client"] };
    const handled = await dispatchRoutes([host.routes], {
      req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody,
    }).catch((error: { status?: number; message?: string; code?: string }) => {
      json(res, error.status ?? 500, { error: error.message ?? "failed", ...(error.code ? { code: error.code } : {}) });
      return true;
    });
    if (!handled) json(res, 404, { error: "not found" });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, options: { client?: boolean; authorization?: string; cookie?: string } = {}) => {
    const headers: Record<string, string> = {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(options.client ? { "x-test-client": "1" } : {}),
      ...(options.authorization ? { authorization: options.authorization } : {}),
      ...(options.cookie ? { cookie: options.cookie } : {}),
    };
    const response = await fetch(base + path, {
      method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: response.status, headers: response.headers, body: parsed as Record<string, any> };
  };
  return {
    host, manager, recorded, call, file,
    tick: (ms: number) => { now += ms; },
    removeBot: store.removeBot,
    now: () => now,
    close: async () => { host.close(); await new Promise<void>((resolve) => server.close(() => resolve())); servers.splice(servers.indexOf(server), 1); },
  };
}

describe("integration token admin and public routes", () => {
  it("is admin-only, off by default, creates a scoped token shown once, lists it, audits use, and revokes it", async () => {
    expect(requiredScope("GET", "/api/integration-tokens")).toBe("admin");
    expect(requiredScope("POST", "/api/integration-tokens")).toBe("admin");
    const h = await harness();
    try {
      const initial = await h.call("GET", "/api/integration-tokens");
      expect(initial.status).toBe(200);
      expect(initial.body).toMatchObject({ enabled: false, tokens: [], actions: ["send", "read", "routines", "approvals"] });
      expect((await h.call("GET", "/api/integration-tokens", undefined, { client: true })).status).toBe(403);

      expect(await h.call("POST", "/api/integration-tokens/settings", { enabled: true })).toMatchObject({ status: 200, body: { enabled: true } });
      const created = await h.call("POST", "/api/integration-tokens", {
        name: "CI", botIds: ["b1"], actions: ["send", "read"], expiresInDays: 30, rateLimitPerMinute: 5,
      });
      expect(created.status).toBe(201);
      expect(created.headers.get("cache-control")).toBe("no-store");
      const secret = created.body.secret as string;
      expect(secret).toMatch(/^omb_int_[A-Za-z0-9_-]{43}$/);
      expect(created.body.token).toMatchObject({ name: "CI", botIds: ["b1"], actions: ["send", "read"], rateLimitPerMinute: 5, useCount: 0 });
      expect(created.body.token.expiresAt).toBe(h.now() + 30 * 24 * 60 * 60_000);
      expect(JSON.stringify(created.body.token)).not.toContain(secret);
      expect(readFileSync(h.file, "utf8")).not.toContain(secret);

      expect(await h.call("POST", "/api/integration-tokens", { name: "Missing", botIds: ["nope"], actions: ["send"] }))
        .toMatchObject({ status: 400, body: { code: "unknown_bot", botId: "nope" } });
      expect(await h.call("POST", "/api/integration-tokens", { name: "", botIds: ["b1"], actions: ["send"] }))
        .toMatchObject({ status: 400, body: { code: "invalid_request" } });

      const listed = await h.call("GET", "/api/integration-tokens");
      expect(listed.body.tokens).toHaveLength(1);
      expect(listed.body.tokens[0]).toEqual(created.body.token);
      expect(JSON.stringify(listed.body)).not.toContain(secret);
      expect(listed.body.tokens[0]).not.toHaveProperty("keyHash");

      const me = await h.call("GET", "/v1/me", undefined, { authorization: `Bearer ${secret}`, cookie: "omb_session=ignored" });
      expect(me.status).toBe(200);
      expect(me.headers.get("cache-control")).toBe("no-store");
      expect(me.body.token).toMatchObject({ id: created.body.token.id, name: "CI", botIds: ["b1"], actions: ["send", "read"], useCount: 1 });
      expect(me.body.token).not.toHaveProperty("keyHash");

      expect((await h.call("GET", "/v1/me")).status).toBe(401);
      expect((await h.call("GET", "/v1/me", undefined, { cookie: "omb_session=ignored" })).body).toMatchObject({ code: "invalid_token" });
      expect((await h.call("GET", "/v1/me", undefined, { authorization: "Basic abc" })).status).toBe(401);

      const audit = await h.call("GET", `/api/integration-tokens/audit?tokenId=${created.body.token.id}`);
      expect(audit.status).toBe(200);
      expect(audit.body.audit[0]).toMatchObject({ tokenId: created.body.token.id, method: "GET", path: "/v1/me", statusCode: 200, outcome: "accepted" });

      const revoked = await h.call("DELETE", `/api/integration-tokens/${created.body.token.id}`);
      expect(revoked.status).toBe(200);
      expect(revoked.body.token.revokedAt).toBe(h.now());
      expect(await h.call("GET", "/v1/me", undefined, { authorization: `Bearer ${secret}` }))
        .toMatchObject({ status: 401, body: { code: "token_revoked" } });
      expect((await h.call("DELETE", "/api/integration-tokens/not-found")).status).toBe(404);

      expect(h.recorded.map(({ row }) => row.action)).toEqual(["integration-token.on", "integration-token.create", "integration-token.revoke"]);
      expect(h.recorded[0]!.row).toMatchObject({ category: "config", target: { kind: "settings" } });
      expect(h.recorded[1]!.row.target).toMatchObject({ kind: "integration-token", id: created.body.token.id, name: "CI" });
    } finally {
      await h.close();
    }
  });

  it("applies per-token rate limits, disablement, expiry, and unknown versioned paths", async () => {
    const h = await harness();
    try {
      await h.call("POST", "/api/integration-tokens/settings", { enabled: true });
      const fast = await h.call("POST", "/api/integration-tokens", { name: "Fast", botIds: ["b1"], actions: ["send"], rateLimitPerMinute: 1 });
      const fastSecret = fast.body.secret as string;
      expect((await h.call("GET", "/v1/me", undefined, { authorization: `Bearer ${fastSecret}` })).status).toBe(200);
      const limited = await h.call("GET", "/v1/me", undefined, { authorization: `Bearer ${fastSecret}` });
      expect(limited.status).toBe(429);
      expect(limited.body.code).toBe("rate_limited");
      expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
      h.tick(60_001);
      expect((await h.call("GET", "/v1/me", undefined, { authorization: `Bearer ${fastSecret}` })).status).toBe(200);

      await h.call("POST", "/api/integration-tokens/settings", { enabled: false });
      expect(await h.call("GET", "/v1/me", undefined, { authorization: `Bearer ${fastSecret}` }))
        .toMatchObject({ status: 403, body: { code: "integration_api_disabled" } });
      await h.call("POST", "/api/integration-tokens/settings", { enabled: true });

      const expiring = await h.call("POST", "/api/integration-tokens", { name: "Expiring", botIds: ["b1"], actions: ["read"], expiresAt: h.now() + 100 });
      h.tick(101);
      expect(await h.call("GET", "/v1/me", undefined, { authorization: `Bearer ${expiring.body.secret}` }))
        .toMatchObject({ status: 401, body: { code: "token_expired" } });

      expect((await h.call("GET", "/v1/not-a-route")).status).toBe(404);
      expect((await h.call("POST", "/v1/me")).status).toBe(405);
    } finally {
      await h.close();
    }
  });

  it("removes a deleted bot from token scopes and revokes tokens left with no bots", async () => {
    const h = await harness();
    try {
      await h.call("POST", "/api/integration-tokens/settings", { enabled: true });
      const both = await h.call("POST", "/api/integration-tokens", { name: "Both", botIds: ["b1", "b2"], actions: ["read"] });
      const only = await h.call("POST", "/api/integration-tokens", { name: "Only", botIds: ["b1"], actions: ["read"] });
      h.removeBot("b1");
      const listed = (await h.call("GET", "/api/integration-tokens")).body.tokens as Array<Record<string, any>>;
      const byId = new Map(listed.map((token) => [token.id, token]));
      expect(byId.get(both.body.token.id)).toMatchObject({ botIds: ["b2"] });
      expect(byId.get(both.body.token.id)!.revokedAt).toBeUndefined();
      expect(byId.get(only.body.token.id)!.revokedAt).toBeDefined();
      expect((await h.call("GET", "/v1/me", undefined, { authorization: `Bearer ${only.body.secret}` })).status).toBe(401);
      expect((await h.call("GET", "/v1/me", undefined, { authorization: `Bearer ${both.body.secret}` })).status).toBe(200);
    } finally {
      await h.close();
    }
  });

  it("fails closed when the token file is unreadable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-integration-host-"));
    dirs.push(dir);
    const file = join(dir, "integration-tokens.json");
    writeFileSync(file, "{broken");
    const manager = new IntegrationTokenManager({ file });
    const host = createIntegrationTokenHost({ manager, record: () => {} });
    try {
      expect((await defaultCall(host, "POST", "/api/integration-tokens/settings", { enabled: true })).status).toBe(503);
      expect((await defaultCall(host, "GET", "/v1/me", undefined, "Bearer omb_int_x")).status).toBe(503);
    } finally {
      host.close();
    }
  });
});

async function defaultCall(
  host: ReturnType<typeof createIntegrationTokenHost>,
  method: string,
  path: string,
  body?: unknown,
  authorization?: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (await host.handle(req, res, url)) return;
    const handled = await dispatchRoutes([host.routes], {
      req, res, url, path: url.pathname, method: req.method ?? "GET",
      auth: { kind: "loopback", scopes: ["admin", "client"] }, json, readBody,
    });
    if (!handled) json(res, 404, { error: "not found" });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const response = await fetch(base + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(authorization ? { authorization } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}
