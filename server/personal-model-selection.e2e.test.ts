import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SignJWT } from "jose";

import { MXM_PREFERRED_MODEL } from "./personal-model-selection.ts";
import { LITELLM_BASE_URL } from "./personal-litellm.ts";
import { launchEntraServerFixture, type EntraServerFixture } from "./testing/entra-server-fixture.ts";
import { rsaJwk, TEST_ADMIN_OID, TEST_CLIENT, TEST_ISSUER, TEST_MEMBER_OID, TEST_TENANT } from "./testing/entra-test-fixtures.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type User = { oid: string; email: string; key: string; models: string[] };
const users: User[] = [
  { oid: TEST_ADMIN_OID, email: "a@example.test", key: "fake-key-A", models: ["model-a", MXM_PREFERRED_MODEL] },
  { oid: TEST_MEMBER_OID, email: "b@example.test", key: "fake-key-B", models: ["model-b"] },
];

describe("personal LiteLLM interactive onboarding fixture", () => {
  it("keeps catalogs, defaults, creation and first use caller-scoped", async () => {
    const signing = await rsaJwk();
    let current = users[0]!;
    let nonce = "";
    const fakeEntra = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname.endsWith("/.well-known/openid-configuration")) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ issuer: TEST_ISSUER, authorization_endpoint: `https://login.microsoftonline.com/${TEST_TENANT}/oauth2/v2.0/authorize`, token_endpoint: `https://login.microsoftonline.com/${TEST_TENANT}/oauth2/v2.0/token`, jwks_uri: `https://login.microsoftonline.com/${TEST_TENANT}/discovery/v2.0/keys` }));
      } else if (url.pathname.endsWith("/discovery/v2.0/keys")) {
        res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ keys: [signing.jwk] }));
      } else if (url.pathname.endsWith("/oauth2/v2.0/token")) {
        for await (const _chunk of req) { /* drain the fixture request */ }
        const idToken = await new SignJWT({ tid: TEST_TENANT, oid: current.oid, nonce, azp: TEST_CLIENT, email: current.email, preferred_username: current.email, name: current.email, roles: ["OpenMausBot.Admin"] })
          .setProtectedHeader({ alg: "RS256", kid: signing.jwk.kid }).setIssuer(TEST_ISSUER).setAudience(TEST_CLIENT).setIssuedAt().setNotBefore(Math.floor(Date.now() / 1000)).setExpirationTime("5m").sign(signing.privateKey);
        res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ id_token: idToken }));
      } else { res.statusCode = 404; res.end(); }
    });
    await new Promise<void>((resolve) => fakeEntra.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => { if (fakeEntra.listening) fakeEntra.close(() => resolve()); else resolve(); }));

    const completions: Array<{ key: string; model: string }> = [];
    const fakePersonal = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      let text = ""; for await (const chunk of req) text += chunk;
      if (url.pathname === "/internal/mausbot/litellm-key") {
        const body = JSON.parse(text);
        const user = users.find((candidate) => candidate.oid === body.objectId);
        if (!user) { res.statusCode = 404; res.end(JSON.stringify({ error: "unknown fixture person" })); return; }
        res.setHeader("cache-control", "no-store"); res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ secret: user.key, baseUrl: LITELLM_BASE_URL, keyId: `key-${user.email}`, updatedAt: 1 }));
        return;
      }
      const key = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
      const user = users.find((candidate) => candidate.key === key);
      if (!user) { res.statusCode = 401; res.end(JSON.stringify({ error: "bad fixture key" })); return; }
      if (url.pathname === "/v1/models") {
        res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ data: user.models.map((id) => ({ id })) })); return;
      }
      if (url.pathname === "/v1/chat/completions") {
        const body = JSON.parse(text); completions.push({ key, model: body.model });
        res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ choices: [{ message: { content: `completed ${body.model}` }, finish_reason: "stop" }] })); return;
      }
      res.statusCode = 404; res.end(JSON.stringify({ error: "unknown fixture route" }));
    });
    await new Promise<void>((resolve) => fakePersonal.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => { if (fakePersonal.listening) fakePersonal.close(() => resolve()); else resolve(); }));

    const capabilityKey = "fixture-internal-capability-key-32-bytes";
    const fixture: EntraServerFixture = await launchEntraServerFixture((fakeEntra.address() as AddressInfo).port, {
      WONDERWORK_INTERNAL_URL: "http://wonderwork:8000",
      WONDERWORK_MAUSBOT_SERVICE_SECRET: "fixture-service-secret",
      OMB_TEST_PERSONAL_FETCH_PORT: String((fakePersonal.address() as AddressInfo).port),
      OMB_TEST_INTERNAL_CAPABILITY_KEY: capabilityKey,
    });
    cleanups.push(() => fixture.close());
    const configPath = join(fixture.dataDir, "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    delete config.defaultModelSelection;
    delete config.newBotDefaults;
    config.instances = { ...config.instances, litellm: { driver: "openai-compat", displayName: "LiteLLM", config: { url: LITELLM_BASE_URL, personalBroker: true } } };
    writeFileSync(configPath, JSON.stringify(config));
    const botsPath = join(fixture.dataDir, "bots.json");
    const seededBots = JSON.parse(readFileSync(botsPath, "utf8")) as Array<Record<string, any>>;
    for (const bot of seededBots) if (bot.defaultBot) bot.modelSelection = { instanceId: "", model: "" };
    writeFileSync(botsPath, JSON.stringify(seededBots));
    await fixture.start();

    async function signIn(user: User): Promise<string> {
      current = user;
      const started = await fetch(`${fixture.url}/api/auth/entra/start`, { redirect: "manual" });
      const authorization = new URL(started.headers.get("location")!);
      const flow = started.headers.get("set-cookie")!.split(";")[0]!;
      nonce = authorization.searchParams.get("nonce")!;
      const callback = await fetch(`${fixture.url}/api/auth/entra/callback?code=fixture&state=${encodeURIComponent(authorization.searchParams.get("state")!)}`, { headers: { cookie: flow }, redirect: "manual" });
      expect(callback.status).toBe(303);
      return callback.headers.get("set-cookie")!.split(",").find((value) => value.includes("omb_session_"))!.trim().split(";")[0]!;
    }
    const cookies = [await signIn(users[0]), await signIn(users[1])] as [string, string];
    async function api(user: number, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
      const response = await fetch(`${fixture.url}${path}`, { method, headers: { cookie: cookies[user]!, origin: fixture.url, "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, body: await response.json() as any };
    }

    const listedA = await api(0, "GET", "/api/instances");
    const listedB = await api(1, "GET", "/api/instances");
    expect(listedA.body.instances.find((row: any) => row.instanceId === "litellm").models.options.map((option: any) => option.id)).toEqual(users[0]!.models);
    expect(listedB.body.instances.find((row: any) => row.instanceId === "litellm").models.options.map((option: any) => option.id)).toEqual(users[1]!.models);
    expect(JSON.stringify(listedA.body)).not.toContain(users[0]!.key);
    expect(JSON.stringify(listedB.body)).not.toContain(users[1]!.key);
    expect((await api(0, "GET", "/api/health/engines")).body).toMatchObject({ engines: 1, personal: { configured: 1 } });
    expect((await api(0, "GET", "/api/bot-defaults")).body.modelSelection).toEqual({ instanceId: "litellm", model: MXM_PREFERRED_MODEL });
    expect((await api(1, "GET", "/api/bot-defaults")).body.modelSelection).toEqual({ instanceId: "litellm", model: "model-b" });

    const createdA = await api(0, "POST", "/api/bots", { name: "A Bot", title: "Specialist", soul: "Do A work." });
    const createdB = await api(1, "POST", "/api/bots", { name: "B Bot", title: "Specialist", soul: "Do B work." });
    expect(createdA.status).toBe(201);
    expect(createdB.status).toBe(201);
    expect(createdA.body.bot.modelSelection).toEqual({ instanceId: "litellm", model: MXM_PREFERRED_MODEL });
    expect(createdB.body.bot.modelSelection).toEqual({ instanceId: "litellm", model: "model-b" });
    expect((await api(1, "POST", "/api/bots", { name: "Wrong Model", title: "No", soul: "No", modelSelection: { instanceId: "litellm", model: "model-a" }, requireAvailableModel: true })).status).toBe(400);

    users[1]!.models.push(MXM_PREFERRED_MODEL);
    const botsBeforeRace = (await api(0, "GET", "/api/bots")).body.bots as any[];
    const defaultBot = botsBeforeRace.find((bot) => bot.defaultBot);
    expect(defaultBot.modelSelection).toEqual({ instanceId: "", model: "" });
    const race = await Promise.all([
      api(0, "POST", `/api/bots/${defaultBot.id}/messages`, { text: "A first use", sendId: "00000000-0000-4000-8000-00000000000a" }),
      api(1, "POST", `/api/bots/${defaultBot.id}/messages`, { text: "B first use", sendId: "00000000-0000-4000-8000-00000000000b" }),
    ]);
    expect(race).toEqual([expect.objectContaining({ status: 202 }), expect.objectContaining({ status: 202 })]);
    await expect.poll(() => completions.length, { timeout: 20_000 }).toBeGreaterThanOrEqual(1);
    const afterRace = (await api(0, "GET", "/api/bots")).body.bots as any[];
    const materialized = afterRace.find((bot) => bot.id === defaultBot.id).modelSelection;
    expect([MXM_PREFERRED_MODEL, "model-b"]).toContain(materialized.model);
    expect(materialized.instanceId).toBe("litellm");
    expect(new Set(completions.map((completion) => completion.key)).size).toBe(1);

    const chiefId = defaultBot.id as string;
    const chiefTask = await api(0, "POST", `/api/bots/${chiefId}/tasks`, { title: "Chief setup" });
    expect(chiefTask.status).toBe(201);
    expect(chiefTask.body.task.followsBotModel).toBe(true);
    const chiefThread = chiefTask.body.task.threadId as string;
    expect((await api(0, "POST", `/api/bots/${chiefId}/messages`, { threadId: chiefThread, text: "Prepare my team", sendId: "00000000-0000-4000-8000-00000000000c" })).status).toBe(202);
    const capability = await api(0, "POST", "/api/testing/internal-capability", { botId: chiefId, threadId: chiefThread }, { "x-openmausbot-test-capability": capabilityKey });
    expect(capability.status).toBe(201);
    const internal = { authorization: `Bearer ${capability.body.token}` };
    const emptyDepartment = await api(0, "POST", "/api/sidebar-sections", { name: "Empty Department" });
    expect(emptyDepartment.status).toBe(200);
    expect(((await api(0, "GET", "/api/bots")).body.bots as any[]).some((bot) => bot.section === "Empty Department")).toBe(false);
    const catalog = await api(0, "GET", "/api/internal/team-setup-catalog", undefined, internal);
    expect(catalog).toMatchObject({ status: 200 });
    expect(catalog.body.instances.find((row: any) => row.instanceId === "litellm").models.options.map((option: any) => option.id)).toEqual(users[0]!.models);
    const setup = await api(0, "POST", "/api/internal/team-setup-requests", { plan: { reason: "Create Research", newTeams: ["Research"], operations: [{ action: "create", key: "specialist", fields: { name: "Researcher", title: "Researcher", soul: "Research.", section: "Research", modelSelection: { instanceId: "litellm", model: MXM_PREFERRED_MODEL } } }] } }, internal);
    expect(setup.status).toBe(201);
    expect(setup.body.state).toBe("applied");
    expect(setup.body.result.newTeams).toEqual(["Research"]);
    const createBot = await api(0, "POST", "/api/internal/create-bot", { name: "General Helper", role: "Helper", instructions: "Help in General." }, internal);
    expect(createBot.status).toBe(201);
    expect(createBot.body.section).toBe("General");
    expect(createBot.body.modelSelection).toEqual({ instanceId: "litellm", model: MXM_PREFERRED_MODEL });

    const switched = await api(1, "PATCH", `/api/bots/${createdB.body.bot.id}/tasks/${createdB.body.bot.threadId}`, { modelSelection: { instanceId: "litellm", model: MXM_PREFERRED_MODEL }, updateBotDefault: false, requireAvailableModel: true });
    expect(switched.status).toBe(200);
    const explicitTask = await api(1, "POST", `/api/bots/${createdB.body.bot.id}/tasks`, { title: "Explicit personal model" });
    expect(explicitTask.status).toBe(201);
    expect(explicitTask.body.task).toMatchObject({ modelSelection: { instanceId: "litellm", model: MXM_PREFERRED_MODEL }, followsBotModel: false });

    const aOnly = await api(0, "POST", "/api/bots", { name: "A Only", title: "A Only", soul: "A only.", modelSelection: { instanceId: "litellm", model: "model-a" }, requireAvailableModel: true });
    expect(aOnly.status).toBe(201);
    const beforeRefusal = completions.length;
    const refused = await api(1, "POST", `/api/bots/${aOnly.body.bot.id}/messages`, { text: "Must not run", sendId: "00000000-0000-4000-8000-00000000000d" });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/saved model is not available|own LiteLLM catalog/);
    expect(completions).toHaveLength(beforeRefusal);

    const grantsPath = join(fixture.dataDir, "personal-automation-grants.json");
    const savedGrants = () => JSON.parse(readFileSync(grantsPath, "utf8")).grants as any[];
    const schedule = { type: "daily", time: "09:00" };
    const routine = await api(0, "POST", "/api/routines", { name: "Review routine", prompt: "Review", botId: createdA.body.bot.id, enabled: true, schedule });
    const hook = await api(0, "POST", "/api/webhooks", { name: "Review hook", prompt: "Review", botId: createdA.body.bot.id, enabled: true });
    expect([routine.status, hook.status]).toEqual([201, 201]);
    const routineId = routine.body.routine.id as string, hookId = hook.body.webhook.id as string;
    expect((await api(1, "PATCH", `/api/routines/${routineId}`, { enabled: true })).status).toBe(403);
    expect((await api(1, "PATCH", `/api/webhooks/${hookId}`, { enabled: true })).status).toBe(403);
    expect((await api(0, "GET", "/api/routines")).body.routines.find((row: any) => row.id === routineId).enabled).toBe(true);
    expect((await api(0, "GET", "/api/webhooks")).body.webhooks.find((row: any) => row.id === hookId).enabled).toBe(true);
    expect(savedGrants().map((grant) => grant.grantId).sort()).toEqual([`routine:${routineId}`, `webhook:${hookId}`].sort());
    expect((await api(0, "PATCH", `/api/routines/${routineId}`, { botId: createdB.body.bot.id })).status).toBe(200);
    expect((await api(0, "PATCH", `/api/webhooks/${hookId}`, { botId: createdB.body.bot.id })).status).toBe(200);
    expect(savedGrants()).toEqual([]);
    expect((await api(1, "PATCH", `/api/routines/${routineId}`, { enabled: true })).status).toBe(200);
    expect((await api(1, "PATCH", `/api/webhooks/${hookId}`, { enabled: true })).status).toBe(200);
    expect(savedGrants().map((grant) => grant.grantId).sort()).toEqual([`routine:${routineId}`, `webhook:${hookId}`].sort());

    const internalRoutineRefusal = await api(0, "POST", "/api/internal/trigger-requests", { fromBotId: chiefId, fromThreadId: chiefThread, forBotId: createdB.body.bot.id, action: "resume", triggerId: routineId }, internal);
    const internalHookRefusal = await api(0, "POST", "/api/internal/trigger-requests", { fromBotId: chiefId, fromThreadId: chiefThread, forBotId: createdB.body.bot.id, action: "resume", triggerId: hookId }, internal);
    expect([internalRoutineRefusal.status, internalHookRefusal.status], JSON.stringify({ internalRoutineRefusal, internalHookRefusal })).toEqual([403, 403]);
    expect((await api(0, "GET", "/api/routines")).body.routines.find((row: any) => row.id === routineId).enabled).toBe(true);
    expect((await api(0, "GET", "/api/webhooks")).body.webhooks.find((row: any) => row.id === hookId).enabled).toBe(true);
    expect(savedGrants().map((grant) => grant.grantId).sort()).toEqual([`routine:${routineId}`, `webhook:${hookId}`].sort());

    const pausedGrants = savedGrants();
    expect((await api(1, "PATCH", `/api/routines/${routineId}`, { enabled: false })).status).toBe(200);
    expect((await api(1, "PATCH", `/api/webhooks/${hookId}`, { enabled: false })).status).toBe(200);
    writeFileSync(grantsPath, JSON.stringify({ version: 1, grants: pausedGrants }));
    await fixture.restart();
    expect((await api(0, "PATCH", `/api/routines/${routineId}`, { enabled: true })).status).toBe(403);
    expect((await api(0, "PATCH", `/api/webhooks/${hookId}`, { enabled: true })).status).toBe(403);
    const pausedChiefTask = await api(0, "POST", `/api/bots/${chiefId}/tasks`, { title: "Paused grant review" });
    const pausedChiefThread = pausedChiefTask.body.task.threadId as string;
    expect((await api(0, "POST", `/api/bots/${chiefId}/messages`, { threadId: pausedChiefThread, text: "Review paused grants", sendId: "00000000-0000-4000-8000-00000000000e" })).status).toBe(202);
    const pausedCapability = await api(0, "POST", "/api/testing/internal-capability", { botId: chiefId, threadId: pausedChiefThread }, { "x-openmausbot-test-capability": capabilityKey });
    const pausedInternal = { authorization: `Bearer ${pausedCapability.body.token}` };
    const pausedRoutineRefusal = await api(0, "POST", "/api/internal/trigger-requests", { fromBotId: chiefId, fromThreadId: pausedChiefThread, forBotId: createdB.body.bot.id, action: "resume", triggerId: routineId }, pausedInternal);
    const pausedHookRefusal = await api(0, "POST", "/api/internal/trigger-requests", { fromBotId: chiefId, fromThreadId: pausedChiefThread, forBotId: createdB.body.bot.id, action: "resume", triggerId: hookId }, pausedInternal);
    expect([pausedRoutineRefusal.status, pausedHookRefusal.status], JSON.stringify({ pausedRoutineRefusal, pausedHookRefusal })).toEqual([403, 403]);
    expect((await api(0, "GET", "/api/routines")).body.routines.find((row: any) => row.id === routineId).enabled).toBe(false);
    expect((await api(0, "GET", "/api/webhooks")).body.webhooks.find((row: any) => row.id === hookId).enabled).toBe(false);
    expect(savedGrants()).toEqual(pausedGrants);

    for (const user of [0, 1]) {
      expect((await api(user, "PATCH", "/api/config", { newBotDefaults: { profile: { modelSelection: { instanceId: "litellm", model: user === 0 ? MXM_PREFERRED_MODEL : "model-b" } }, memory: {}, skills: [], routines: [] } })).status).toBe(409);
      expect((await api(user, "PATCH", "/api/config", { defaultModelSelection: { instanceId: "litellm", model: user === 0 ? MXM_PREFERRED_MODEL : "model-b" } })).status).toBe(409);
    }
    const genericRow = listedA.body.instances.find((row: any) => row.instanceId !== "litellm" && row.models.options.length);
    const genericSelection = { instanceId: genericRow.instanceId, model: genericRow.models.options[0].id };
    expect((await api(0, "PATCH", "/api/config", { defaultModelSelection: genericSelection })).status).toBe(200);
    expect((await api(0, "PATCH", "/api/config", { newBotDefaults: { profile: { modelSelection: genericSelection }, memory: {}, skills: [], routines: [] } })).status).toBe(200);

    const savedConfig = JSON.parse(readFileSync(configPath, "utf8"));
    expect(savedConfig.defaultModelSelection).toEqual(genericSelection);
    expect(savedConfig.newBotDefaults.profile.modelSelection).toEqual(genericSelection);
    expect(JSON.stringify({ defaultModelSelection: savedConfig.defaultModelSelection, newBotDefaults: savedConfig.newBotDefaults })).not.toContain("litellm");
    expect(JSON.stringify(savedConfig)).not.toContain(users[0]!.key);
    expect(JSON.stringify(savedConfig)).not.toContain(users[1]!.key);
  }, 120_000);
});
