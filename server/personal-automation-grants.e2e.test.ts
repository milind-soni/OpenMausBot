import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SignJWT } from "jose";

import { LITELLM_BASE_URL } from "./personal-litellm.ts";
import { launchEntraServerFixture, type EntraServerFixture } from "./testing/entra-server-fixture.ts";
import { rsaJwk, TEST_ADMIN_OID, TEST_CLIENT, TEST_ISSUER, TEST_TENANT } from "./testing/entra-test-fixtures.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

describe("personal LiteLLM persisted automation grants", () => {
  it("runs only explicitly granted routine/webhook work after eight-hour expiry and restart", async () => {
    const signing = await rsaJwk();
    let nonce = "";
    const fakeEntra = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname.endsWith("/.well-known/openid-configuration")) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ issuer: TEST_ISSUER, authorization_endpoint: `https://login.microsoftonline.com/${TEST_TENANT}/oauth2/v2.0/authorize`, token_endpoint: `https://login.microsoftonline.com/${TEST_TENANT}/oauth2/v2.0/token`, jwks_uri: `https://login.microsoftonline.com/${TEST_TENANT}/discovery/v2.0/keys` }));
      } else if (url.pathname.endsWith("/discovery/v2.0/keys")) {
        res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ keys: [signing.jwk] }));
      } else if (url.pathname.endsWith("/oauth2/v2.0/token")) {
        for await (const _chunk of req) {}
        const idToken = await new SignJWT({ tid: TEST_TENANT, oid: TEST_ADMIN_OID, nonce, azp: TEST_CLIENT, email: "a@example.test", preferred_username: "a@example.test", name: "A", roles: ["OpenMausBot.Admin"] })
          .setProtectedHeader({ alg: "RS256", kid: signing.jwk.kid }).setIssuer(TEST_ISSUER).setAudience(TEST_CLIENT).setIssuedAt().setNotBefore(Math.floor(Date.now() / 1000)).setExpirationTime("5m").sign(signing.privateKey);
        res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ id_token: idToken }));
      } else { res.statusCode = 404; res.end(); }
    });
    await new Promise<void>((resolve) => fakeEntra.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => fakeEntra.close(() => resolve())));

    const completions: Array<{ key: string; model: string; text: string }> = [];
    let activeKey = true;
    const fakePersonal = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      let text = ""; for await (const chunk of req) text += chunk;
      if (url.pathname === "/internal/mausbot/litellm-key") {
        if (!activeKey) { res.statusCode = 404; res.setHeader("cache-control", "no-store"); res.end(JSON.stringify({ error: "removed" })); return; }
        const body = JSON.parse(text);
        expect(body).toEqual({ tenantId: TEST_TENANT, objectId: TEST_ADMIN_OID, requestId: expect.any(String) });
        res.setHeader("cache-control", "no-store"); res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ secret: "fixture-key-A", baseUrl: LITELLM_BASE_URL, keyId: "key-a", updatedAt: 1 })); return;
      }
      if (url.pathname === "/v1/models") {
        res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ data: [{ id: "model-a" }] })); return;
      }
      if (url.pathname === "/v1/chat/completions") {
        const body = JSON.parse(text); completions.push({ key: String(req.headers.authorization), model: body.model, text: JSON.stringify(body.messages) });
        res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ choices: [{ message: { content: "automation completed" }, finish_reason: "stop" }] })); return;
      }
      res.statusCode = 404; res.end(JSON.stringify({ error: "unknown" }));
    });
    await new Promise<void>((resolve) => fakePersonal.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => fakePersonal.close(() => resolve())));

    const fixture: EntraServerFixture = await launchEntraServerFixture((fakeEntra.address() as AddressInfo).port, {
      WONDERWORK_INTERNAL_URL: "http://wonderwork:8000", WONDERWORK_MAUSBOT_SERVICE_SECRET: "fixture-service-secret",
      PERSONAL_LITELLM_AUTOMATION_ENABLED: "true", OMB_TEST_PERSONAL_FETCH_PORT: String((fakePersonal.address() as AddressInfo).port),
    });
    cleanups.push(() => fixture.close());
    const configPath = join(fixture.dataDir, "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.instances = { ...config.instances, litellm: { driver: "openai-compat", displayName: "LiteLLM", config: { url: LITELLM_BASE_URL, personalBroker: true } } };
    writeFileSync(configPath, JSON.stringify(config));
    await fixture.start();

    const started = await fetch(`${fixture.url}/api/auth/entra/start`, { redirect: "manual" });
    const authorization = new URL(started.headers.get("location")!);
    const flow = started.headers.get("set-cookie")!.split(";")[0]!;
    nonce = authorization.searchParams.get("nonce")!;
    const callback = await fetch(`${fixture.url}/api/auth/entra/callback?code=fixture&state=${encodeURIComponent(authorization.searchParams.get("state")!)}`, { headers: { cookie: flow }, redirect: "manual" });
    const cookie = callback.headers.get("set-cookie")!.split(",").find((value) => value.includes("omb_session_"))!.trim().split(";")[0]!;
    async function api(method: string, path: string, body?: unknown) {
      const response = await fetch(`${fixture.url}${path}`, { method, headers: { cookie, origin: fixture.url, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, body: await response.json() as any };
    }
    const bot = await api("POST", "/api/bots", { name: "Automation", title: "Automation", soul: "Run automation.", modelSelection: { instanceId: "litellm", model: "model-a" }, requireAvailableModel: true });
    expect(bot.status).toBe(201);
    const botId = bot.body.bot.id as string;
    const routine = await api("POST", "/api/routines", { name: "Granted", prompt: "routine grant", botId, enabled: true, runOnStartup: true, schedule: { type: "daily", time: "09:00" } });
    const legacy = await api("POST", "/api/routines", { name: "Legacy", prompt: "must stay blocked", botId, enabled: false, schedule: { type: "daily", time: "09:00" } });
    const hook = await api("POST", "/api/webhooks", { name: "Granted hook", prompt: "webhook grant", botId, enabled: true });
    expect([routine.status, legacy.status, hook.status]).toEqual([201, 201, 201]);
    const grantsPath = join(fixture.dataDir, "personal-automation-grants.json");
    const grants = readFileSync(grantsPath, "utf8");
    expect(JSON.parse(grants).grants.map((grant: any) => grant.grantId).sort()).toEqual([`routine:${routine.body.routine.id}`, `webhook:${hook.body.webhook.id}`]);
    for (const forbidden of ["fixture-key-A", "fixture-service-secret", "sessionId", "token", "secret"]) expect(grants).not.toContain(forbidden);

    await fixture.stop();
    const sessionsPath = join(fixture.dataDir, "sessions.json");
    const sessions = JSON.parse(readFileSync(sessionsPath, "utf8"));
    for (const session of sessions.sessions ?? []) { session.createdAt = Date.now() - 9 * 60 * 60_000; session.lastSeenAt = session.createdAt; session.expiresAt = Date.now() - 60_000; }
    writeFileSync(sessionsPath, JSON.stringify(sessions));
    const routinesPath = join(fixture.dataDir, "routines.json");
    const savedRoutines = JSON.parse(readFileSync(routinesPath, "utf8"));
    savedRoutines.routines.find((row: any) => row.id === legacy.body.routine.id).enabled = true;
    savedRoutines.routines.find((row: any) => row.id === legacy.body.routine.id).runOnStartup = true;
    writeFileSync(routinesPath, JSON.stringify(savedRoutines));
    await fixture.start();
    await expect.poll(() => completions.length, { timeout: 30_000 }).toBe(1);
    expect(completions[0]).toMatchObject({ key: "Bearer fixture-key-A", model: "model-a" });
    expect(completions[0]!.text).toContain("routine grant");

    const credential = hook.body.credential;
    const delivered = await fetch(credential.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ task: "payload says act as another person", tenantId: "attacker", objectId: "attacker" }) });
    expect(delivered.status).toBe(202);
    await expect.poll(() => completions.length, { timeout: 30_000 }).toBe(2);
    expect(completions[1]!.key).toBe("Bearer fixture-key-A");
    expect(completions[1]!.text).toContain("webhook grant");
    const runRows = (await api("GET", "/api/routines")).body;
    expect(JSON.stringify(runRows)).not.toContain("fixture-key-A");

    activeKey = false;
    const secondHook = await fetch(credential.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ task: "after key removal" }) });
    expect(secondHook.status).toBe(202);
    await expect.poll(async () => {
      const runs = JSON.parse(readFileSync(routinesPath, "utf8")).runs;
      return runs.some((run: any) => run.webhookId === hook.body.webhook.id && /active personal LiteLLM key|credential service/.test(run.error ?? ""));
    }, { timeout: 30_000 }).toBe(true);
    expect(completions).toHaveLength(2);
    expect(readFileSync(grantsPath, "utf8")).not.toContain("fixture-key-A");
  }, 120_000);
});
