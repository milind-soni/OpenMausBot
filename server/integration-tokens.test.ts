import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { INTEGRATION_TOKEN_DEFAULT_RATE_LIMIT, INTEGRATION_TOKEN_PREFIX, type IntegrationAction } from "../shared/integration-api.ts";
import { authorizeIntegrationRequest, IntegrationTokenManager } from "./integration-tokens.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function setup(options: { start?: number; file?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-integration-tokens-"));
  dirs.push(dir);
  let now = options.start ?? 1_700_000_000_000;
  const clock = () => now;
  const file = options.file ?? join(dir, "integration-tokens.json");
  const manager = new IntegrationTokenManager({ file, now: clock });
  return {
    manager,
    file,
    reopen: () => new IntegrationTokenManager({ file, now: clock }),
    tick: (ms: number) => { now += ms; },
  };
}

describe("integration tokens", () => {
  it("is off by default, stores only a hash, shows the token once, and reloads", () => {
    const { manager, file, reopen } = setup();
    expect(manager.status()).toEqual({ enabled: false, tokens: [] });
    const created = manager.create({ name: "CI deploy", botIds: ["b1"], actions: ["send"] });
    expect(created.secret).toMatch(/^omb_int_[A-Za-z0-9_-]{43}$/);
    expect(created.token).toMatchObject({ name: "CI deploy", botIds: ["b1"], actions: ["send"], rateLimitPerMinute: INTEGRATION_TOKEN_DEFAULT_RATE_LIMIT, useCount: 0 });
    expect(created.token.prefix).toBe(created.secret.slice(0, INTEGRATION_TOKEN_PREFIX.length + 6));
    expect(JSON.stringify(created.token)).not.toContain(created.secret);
    const raw = readFileSync(file, "utf8");
    expect(raw).not.toContain(created.secret);
    expect(raw).toMatch(/"keyHash": "[a-f0-9]{64}"/);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(reopen().list()).toEqual([created.token]);
  });

  it("authorizes only its bots and actions, honors expiry and revocation, and records use", () => {
    const { manager, reopen, tick } = setup();
    const now = 1_700_000_000_000;
    manager.setEnabled(true);
    const first = manager.create({ name: "Sender", botIds: ["b1"], actions: ["send", "read"], expiresAt: now + 5_000, rateLimitPerMinute: 10 });

    const allowed = authorizeIntegrationRequest(manager, `Bearer ${first.secret}`, { botId: "b1", action: "send" }, { method: "POST", path: "/v1/bots/b1/messages" });
    expect(allowed).toMatchObject({ ok: true, token: { id: first.token.id } });
    if (!allowed.ok) throw new Error("expected authorization");
    allowed.complete(202);
    const afterUse = manager.list()[0]!;
    expect(afterUse.useCount).toBe(1);
    expect(afterUse.lastUsedAt).toBe(now);

    expect(manager.authorize(first.secret, { botId: "b2", action: "send" }, { method: "POST", path: "/v1/bots/b2/messages" }))
      .toMatchObject({ ok: false, status: 403, code: "forbidden_scope" });
    expect(manager.authorize(first.secret, { botId: "b1", action: "approvals" }, { method: "POST", path: "/v1/approvals" }))
      .toMatchObject({ ok: false, status: 403, code: "forbidden_scope" });
    expect(manager.authorize("omb_int_not-a-token", {}, { method: "GET", path: "/v1/me" }))
      .toMatchObject({ ok: false, status: 401, code: "invalid_token" });
    expect(manager.authorize(undefined, {}, { method: "GET", path: "/v1/me" }))
      .toMatchObject({ ok: false, status: 401, code: "invalid_token" });

    manager.revoke(first.token.id);
    expect(manager.authorize(first.secret, { botId: "b1", action: "send" }, { method: "POST", path: "/v1/bots/b1/messages" }))
      .toMatchObject({ ok: false, status: 401, code: "token_revoked" });
    expect(manager.list()[0]!.revokedAt).toBe(now);

    const expiring = manager.create({ name: "Expiring", botIds: ["b1"], actions: ["read"], expiresAt: now + 500 });
    tick(501);
    expect(manager.authorize(expiring.secret, {}, { method: "GET", path: "/v1/me" }))
      .toMatchObject({ ok: false, status: 401, code: "token_expired" });
    manager.setEnabled(false);
    expect(manager.authorize(expiring.secret, {}, { method: "GET", path: "/v1/me" }))
      .toMatchObject({ ok: false, status: 403, code: "integration_api_disabled" });

    const audit = manager.listAudit({ tokenId: first.token.id });
    expect(audit[0]).toMatchObject({ tokenId: first.token.id, method: "POST", path: "/v1/bots/b1/messages", statusCode: 401, outcome: "rejected", reason: "token_revoked" });
    expect(audit.some((entry) => entry.outcome === "accepted" && entry.statusCode === 202 && entry.botId === "b1" && entry.action === "send")).toBe(true);
    expect(audit.some((entry) => entry.reason === "forbidden_scope")).toBe(true);
    manager.flush();
    expect(reopen().listAudit({ tokenId: first.token.id })).toEqual(audit);
  });

  it("enforces configurable per-token rate limits and resets after a minute", () => {
    const { manager, tick } = setup();
    manager.setEnabled(true);
    const fast = manager.create({ name: "Fast", botIds: ["b1"], actions: ["send"], rateLimitPerMinute: 1 });
    const normal = manager.create({ name: "Normal", botIds: ["b1"], actions: ["send"] });
    const one = manager.authorize(fast.secret, { botId: "b1", action: "send" }, { method: "POST", path: "/v1/bots/b1/messages" });
    expect(one.ok).toBe(true);
    if (one.ok) one.complete(200);
    const second = manager.authorize(fast.secret, { botId: "b1", action: "send" }, { method: "POST", path: "/v1/bots/b1/messages" });
    expect(second).toMatchObject({ ok: false, status: 429, code: "rate_limited" });
    if (!second.ok) expect(second.retryAfterSeconds).toBeGreaterThanOrEqual(59);
    expect(manager.authorize(normal.secret, { botId: "b1", action: "send" }, { method: "POST", path: "/v1/bots/b1/messages" }).ok).toBe(true);
    tick(60_001);
    expect(manager.authorize(fast.secret, { botId: "b1", action: "send" }, { method: "POST", path: "/v1/bots/b1/messages" }).ok).toBe(true);
  });

  it("rejects invalid token definitions", () => {
    const { manager } = setup();
    const context = { method: "POST", path: "/v1/bots/b1/messages" };
    expect(() => manager.create({ name: " ", botIds: ["b1"], actions: ["send"] })).toThrow(/name/);
    expect(() => manager.create({ name: "Bad\u0000name", botIds: ["b1"], actions: ["send"] })).toThrow(/name/);
    expect(() => manager.create({ name: "No bots", botIds: [], actions: ["send"] })).toThrow(/bot/);
    expect(() => manager.create({ name: "Bad bot", botIds: ["bad bot"], actions: ["send"] })).toThrow(/Bot ids/);
    expect(() => manager.create({ name: "No actions", botIds: ["b1"], actions: [] })).toThrow(/action/);
    expect(() => manager.create({ name: "Unknown action", botIds: ["b1"], actions: ["unknown" as IntegrationAction] })).toThrow(/action/);
    expect(() => manager.create({ name: "Past", botIds: ["b1"], actions: ["send"], expiresAt: 1 })).toThrow(/expiry/);
    expect(() => manager.create({ name: "Rate", botIds: ["b1"], actions: ["send"], rateLimitPerMinute: 0 })).toThrow(/rate/);
    // A valid definition still works after the refused ones.
    const ok = manager.create({ name: "Good", botIds: ["b1"], actions: ["send"], rateLimitPerMinute: 5 });
    expect(manager.list()).toHaveLength(1);
    expect(manager.authorize(ok.secret, { botId: "b1", action: "send" }, context).ok).toBe(false); // API is still off by default.
  });

  it("removes deleted bot scopes and revokes tokens with no bots left", () => {
    const { manager } = setup();
    manager.setEnabled(true);
    const both = manager.create({ name: "Both", botIds: ["b1", "b2"], actions: ["read"] });
    const only = manager.create({ name: "Only", botIds: ["b1"], actions: ["read"] });
    const untouched = manager.create({ name: "Other", botIds: ["b2"], actions: ["read"] });
    const changed = manager.removeBot("b1");
    expect(changed.map((token) => token.id).sort()).toEqual([both.token.id, only.token.id].sort());
    const listed = new Map(manager.list().map((token) => [token.id, token]));
    expect(listed.get(both.token.id)!.botIds).toEqual(["b2"]);
    expect(listed.get(both.token.id)!.revokedAt).toBeUndefined();
    expect(listed.get(only.token.id)!.revokedAt).toBeDefined();
    expect(listed.get(untouched.token.id)!.botIds).toEqual(["b2"]);
    expect(manager.authorize(only.secret, {}, { method: "GET", path: "/v1/me" })).toMatchObject({ ok: false, status: 401, code: "token_revoked" });
    expect(manager.authorize(both.secret, { botId: "b2", action: "read" }, { method: "GET", path: "/v1/bots/b2/transcript" }).ok).toBe(true);
  });

  it("fails closed and refuses writes when the saved file is unreadable", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-integration-tokens-"));
    dirs.push(dir);
    const file = join(dir, "integration-tokens.json");
    writeFileSync(file, "{not json");
    const manager = new IntegrationTokenManager({ file });
    expect(manager.status()).toEqual({ enabled: false, tokens: [] });
    expect(() => manager.setEnabled(true)).toThrow(/could not be read/);
    expect(() => manager.create({ name: "x", botIds: ["b1"], actions: ["send"] })).toThrow(/could not be read/);
    expect(manager.authorize("omb_int_abc", {}, { method: "GET", path: "/v1/me" })).toMatchObject({ ok: false, status: 503, code: "storage_unreadable" });
  });
});
