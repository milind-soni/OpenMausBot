import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-omb.ts";
import { createMonitorClient, createPlatformClient, createSessionClient, createTenantRouter } from "../packages/mausbot-sdk/src/index.ts";
import { launchCloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const context = { subject: "staff-27", resource: "case-18" };
const request = { idempotencyKey: "case-18-message-1" };

async function setup(mode: "happy" | "hang") {
  const fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_MODE: mode });
  const { url } = fixture.info;
  const admin = async (path: string, body?: object, status = 200) => {
    const res = await fetch(url + path, { method: body ? "POST" : "GET", headers: { origin: url, "content-type": "application/json" },
      body: body && JSON.stringify(body) });
    const response = await res.json() as any;
    expect(res.status, response.error).toBe(status);
    return response;
  };
  try {
    const bots = async () => (await admin("/api/bots")).bots;
    const create = async (name: string, tenant?: string) => {
      const { bot } = await admin("/api/bots", { name }, 201);
      const path = "/api/bots/" + bot.id + "/bot-api";
      const api = await admin(path, { enabled: true });
      const install = (action: string) => admin(path + "/platform", { action, tenant });
      const { key, endpoint, workerKey, monitorKey, id: installation } = await install("enable");
      expect(key).toMatch(/^omp_/);
      expect(await install("enable")).not.toHaveProperty("key");
      return { id: bot.id, endpoint, key, workerKey, monitorKey, installation, api, install, path, client: createPlatformClient({ endpoint, token: key, tenant }) };
    };
    return { fixture, admin, bots, create };
  } catch (error) { await fixture.close(); throw error; }
}

it("runs the public SDK against two isolated installations and resumes only a scoped conversation", async () => {
  const { fixture, admin, create, bots } = await setup("happy");
  try {
    const a = await create("Support");
    const b = await create("Inventory");
    const backend = a.client;
    const grant = await backend.createSession({ ...context, permissions: ["read", "chat", "cancel"] });
    for (const token of [a.key, grant.token, a.monitorKey]) {
      const response = await fetch(fixture.info.url + "/api/bots", { headers: { authorization: "Bearer " + token } });
      expect(response.status).toBe(403);
    }
    const user = createSessionClient({ endpoint: a.endpoint, token: grant.token });
    const another = async (overrides: Partial<typeof context>) => createSessionClient({ endpoint: a.endpoint,
      token: (await backend.createSession({ ...context, ...overrides, permissions: ["read", "chat", "cancel"] })).token });
    const send = () => user.send({ message: "Summarise my case" }, request);
    const [run, duplicate] = await Promise.all([send(), send()]);
    expect(duplicate.id).toBe(run.id);
    const poll = { timeout: hostTimeout(40_000), interval: 150 };
    await expect.poll(() => user.get(run.id), poll).toMatchObject({ status: "completed", reply: "hello from fake claude" });
    expect(await send()).toMatchObject({ id: run.id, status: "completed" });
    await expect(user.send({ message: "edited" }, request)).rejects.toMatchObject({ status: 409 });
    await expect(b.client.get(run.id)).rejects.toMatchObject({ status: 404 });
    await expect(createSessionClient({ endpoint: b.endpoint, token: grant.token }).get(run.id)).rejects.toMatchObject({ status: 401 });
    await expect(createPlatformClient({ endpoint: a.endpoint, token: a.api.key }).list()).rejects.toMatchObject({ status: 401 });
    for (const other of [await another({ resource: "another" }), await another({ subject: "stranger" })]) {
      expect(await other.list()).toEqual({ runs: [] });
      expect(await other.events()).toEqual({ events: [] });
      await expect(other.get(run.id)).rejects.toMatchObject({ status: 404 });
      await expect(other.send({ parentId: run.id, message: "read" }, request)).rejects.toMatchObject({ status: 404 });
    }
    const next = await user.send({ message: "Continue", parentId: run.id }, { idempotencyKey: "next" });
    await expect.poll(() => user.get(next.id), poll).toMatchObject({ status: "completed" });
    await expect(user.send({ message: "Fork", parentId: run.id }, { idempotencyKey: "fork" })).rejects.toMatchObject({ code: "not_latest" });
    const tasks = (await bots()).find((item: { id: string }) => item.id === a.id).tasks.filter((t: { botApi: boolean }) => t.botApi);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ approvalMode: "ask" });
    expect(tasks[0].botApiAsOwner).toBeFalsy();
    const dump = JSON.parse(readFileSync(join(fixture.info.dataDir, "fake-claude-dump.json"), "utf8"));
    expect(dump.argv).toContain("--restricted");
    expect(Object.keys(dump.mcpConfig?.mcpServers ?? {})).toEqual([]);
    const changes = (await user.events()).events;
    expect(changes.filter(change => change.status === "completed")).toHaveLength(2);
    expect((await user.events(changes.at(-1)!.cursor)).events).toEqual([]);
    expect(readFileSync(join(fixture.info.dataDir, "bot-api.json"), "utf8")).not.toContain(a.key);
    const handoff = await fetch(a.api.url, {
      method: "POST", headers: { authorization: "Bearer " + a.api.key, "content-type": "application/json" },
      body: JSON.stringify({ message: "Operator handoff", thread: tasks[0].threadId }),
    });
    expect(handoff.status).toBe(404);
    const read = await fetch(a.api.url + "?thread=" + tasks[0].threadId, { headers: { authorization: "Bearer " + a.api.key } });
    expect(read.status).toBe(404);
    expect((await user.get(next.id)).status).toBe("completed");
    const rotated = await a.install("rotate");
    await expect(backend.list()).rejects.toMatchObject({ status: 401 });
    await expect(user.get(run.id)).rejects.toMatchObject({ status: 401 });
    const replacement = createPlatformClient({ endpoint: a.endpoint, token: rotated.key });
    expect(await replacement.get(run.id)).toMatchObject({ status: "completed" });
    await admin(a.path, { enabled: false });
    await expect(replacement.list()).rejects.toMatchObject({ status: 401 });
  } finally { await fixture.close(); }
}, hostTimeout(150_000));

it("cancels an active confined turn from a session and refuses a revoked session", async () => {
  const { fixture, create } = await setup("hang");
  try {
    const { endpoint, client } = await create("Help");
    const grant = await client.createSession({ ...context, permissions: ["read", "cancel"] });
    const user = createSessionClient({ endpoint, token: grant.token });
    await expect(user.send({ message: "denied" }, request)).rejects.toMatchObject({ status: 403 });
    const run = await client.send({ ...context, message: "Hold this turn" }, request);
    expect(run.status).toBe("running");
    expect(await user.cancel(run.id)).toMatchObject({ status: "cancelled" });
    expect(await client.get(run.id)).toMatchObject({ status: "cancelled" });
    await client.revokeSession(grant.id);
    await expect(user.list()).rejects.toMatchObject({ status: 401 });
  } finally { await fixture.close(); }
}, hostTimeout(120_000));

it("limits a Team Cloud installation to admins and accepts the installation key only at the receiver", async () => {
  const fixture = await launchCloudSendFixture({
    onePasswordToken: "ops_fake-platform",
    team: { id: "team-platform", name: "Platform", engine: "" },
  });
  try {
    const team = fixture.team!;
    const admin = (await team.pair({ email: "admin@platform.test", role: "admin" })).token!;
    const member = (await team.pair({ email: "member@platform.test", role: "member" })).token!;
    const bot = (await team.as(admin, "POST", "/api/bots", { name: "Support" })).body.bot;
    const path = "/api/bots/" + bot.id + "/bot-api";
    expect((await team.as(admin, "POST", path, { enabled: true })).status).toBe(200);
    const install = (token: string, action: string) => team.as(token, "POST", path + "/platform", { action });
    expect((await install(member, "enable")).status).toBe(403);
    const enabled = await install(admin, "enable");
    expect(enabled.status).toBe(200);
    const key = enabled.body.key;
    expect((await install(member, "rotate")).status).toBe(403);
    expect(typeof key === "string" && key.startsWith("omp_")).toBe(true);
    const denied = await team.as(key, "GET", "/api/bots");
    expect(denied.status).toBe(403);
    expect(denied.body).not.toHaveProperty("bots");
    const receiver = new URL(team.base);
    receiver.port = String(Number(receiver.port) + 1);
    const endpoint = receiver.origin + "/hooks/platform/v1/" + bot.id;
    const client = createPlatformClient({ endpoint, token: key });
    const grant = await client.createSession({ ...context, permissions: ["read"] });
    expect(await createSessionClient({ endpoint, token: grant.token }).list()).toEqual({ runs: [] });
    expect((await install(admin, "disable")).status).toBe(200);
    await expect(client.list()).rejects.toMatchObject({ status: 401 });
  } finally { await fixture.close?.(); }
}, hostTimeout(180_000));

it("routes identical subject, resource and request IDs to different tenant bots and denies cross-tenant reads", async () => {
  const { fixture, create, admin } = await setup("happy");
  try {
    const north = await create("North", "north");
    const south = await create("South", "south");
    await admin(north.path, { enabled: false }, 409);
    await admin(north.path + "/new-key", {}, 409);
    await admin(north.path + "/acts-as-owner", { enabled: true }, 409);
    await admin(north.path + "/platform", { action: "rotate", tenant: "south" }, 409);
    const directory = new Map([["north", north], ["south", south]]);
    const route = createTenantRouter(async tenant => {
      const bot = directory.get(tenant);
      return bot && { endpoint: bot.endpoint, token: bot.key, installation: bot.installation };
    });
    const a = await route("north"), b = await route("south");
    await expect(route("unknown")).rejects.toThrow("Unknown tenant");
    directory.set("north", south);
    await expect(route("north")).rejects.toMatchObject({ code: "tenant_mismatch" });
    const [one, two] = await Promise.all([a.send({ ...context, message: "north" }, request), b.send({ ...context, message: "south" }, request)]);
    expect(one.id).not.toBe(two.id);
    await expect(a.get(two.id)).rejects.toMatchObject({ status: 404 });
    await expect(b.cancel(one.id)).rejects.toMatchObject({ status: 404 });
    expect((await a.events()).events.every(event => event.runId === one.id)).toBe(true);
    const session = await a.createSession({ ...context, permissions: ["read"] });
    const reader = createSessionClient({ endpoint: north.endpoint, tenant: "north", token: session.token });
    await expect.poll(() => reader.get(one.id), { timeout: hostTimeout(30_000) }).toMatchObject({ status: "completed" });
    await expect(createSessionClient({ endpoint: north.endpoint, tenant: "south", token: session.token }).get(one.id))
      .rejects.toMatchObject({ status: 403 });
    const monitor = createMonitorClient({ endpoint: north.endpoint, tenant: "north", token: north.monitorKey });
    expect(await monitor.health()).toMatchObject({ alerts: ["backup_due"], total: 1, counts: { completed: 1 } });
    const worker = createPlatformClient({ endpoint: north.endpoint, tenant: "north", token: north.workerKey });
    expect((await worker.work()).runs).toEqual([]);
    await expect(worker.get(one.id)).rejects.toMatchObject({ status: 403 });
    const fresh = await north.install("rotate");
    await expect(monitor.health()).rejects.toMatchObject({ status: 401 });
    await north.install("disable");
    const legacy = await fetch(north.api.url, {
      method: "POST", headers: { authorization: "Bearer " + north.api.key, "content-type": "application/json" },
      body: JSON.stringify({ message: "old key" }),
    });
    expect(legacy.status).toBe(401);
    expect(fresh.monitorKey).not.toBe(north.monitorKey);
    await expect(reader.list()).rejects.toMatchObject({ status: 401 });
    await expect(worker.work()).rejects.toMatchObject({ status: 401 });
  } finally { await fixture.close(); }
}, hostTimeout(120_000));
