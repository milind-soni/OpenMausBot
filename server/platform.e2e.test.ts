import { existsSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-omb.ts";
import { createAdminClient, createMonitorClient, createPlatformClient, createSessionClient, createTenantRouter, TenantLimitError } from "../packages/mausbot-sdk/src/index.ts";
import { CLOUD_HOST, launchCloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { tenantLicence } from "./testing/tenant-licence.ts";

const context = { subject: "staff-27", resource: "case-18" };
const request = { idempotencyKey: "case-18-message-1" };

/** The tests that need more than one tenant sign a test licence the enterprise layer verifies: skipped without the folder. */
const layer = existsSync(join(import.meta.dirname, "..", "enterprise", "server", "index.ts"));

/** `tenants`: a test licence allowing that many tenants; without it the server allows the one that needs no licence. */
async function setup(mode: "happy" | "hang", tenants?: number) {
  const licence = tenants === undefined ? undefined : tenantLicence(tenants);
  const launched = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_MODE: mode }, undefined, undefined,
    undefined, licence);
  const fixture = { ...launched, close: async () => { try { await launched.close(); } finally { if (licence) await removeTempDir(licence.dir); } } };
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

it("allows one tenant without a licence and tells the SDK what a second one needs", async () => {
  const { fixture, admin, create } = await setup("happy");
  try {
    await create("North", "north");
    await create("North two", "north");
    const { bot } = await admin("/api/bots", { name: "South" }, 201);
    await admin("/api/bots/" + bot.id + "/bot-api", { enabled: true });
    expect(await admin("/api/bots/" + bot.id + "/bot-api/platform", { action: "enable", tenant: "south" }, 409))
      .toEqual({ error: "tenant_licence_required", limit: 1, used: 1 });
    // Installations without a tenant are one tenant together: beside a named one they need a licence too.
    expect(await admin("/api/bots/" + bot.id + "/bot-api/platform", { action: "enable" }, 409))
      .toEqual({ error: "tenant_licence_required", limit: 1, used: 1 });
    expect(await admin("/api/license")).toMatchObject({ tenants: null, tenantsUsed: 1 });
    const label = "SDK operator";
    const { code } = await admin("/api/auth/pairing", { label, scopes: ["admin", "client"], tokenTtlMs: 3_600_000 });
    const { token } = await admin("/api/auth/pair", { label, code });
    const sdk = createAdminClient({ endpoint: fixture.info.url, token });
    const refused = await sdk.bots.provision({ id: "south0001", name: "South", tenant: "south" }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(TenantLimitError);
    expect(refused).toMatchObject({ status: 409, code: "tenant_licence_required", limit: 1, used: 1 });
    expect((refused as Error).message).toBe("This server allows one tenant without an SDK licence. For more, get the MausBot SDK plan (https://mausbot.com/enterprise). If you have it, its licence is missing or out of date on this server.");
    // The bot provision made for the refused tenant goes again.
    expect((await sdk.bots.list()).some(item => item.id === "south0001")).toBe(false);
    await expect(sdk.bots.provision({ id: "north0003", name: "North three", tenant: "north" })).resolves.toMatchObject({ bot: { id: "north0003" } });
  } finally { await fixture.close(); }
}, hostTimeout(120_000));

it.skipIf(!layer)("admits exactly one of two new tenants installed at once with one place left", async () => {
  const { fixture, admin, create } = await setup("happy", 2);
  try {
    await create("North", "north");
    const paths = [];
    for (const name of ["East", "West"]) {
      const { bot } = await admin("/api/bots", { name }, 201);
      await admin("/api/bots/" + bot.id + "/bot-api", { enabled: true });
      paths.push("/api/bots/" + bot.id + "/bot-api/platform");
    }
    const answers = await Promise.all(paths.map(async (path, at) => {
      const res = await fetch(fixture.info.url + path, { method: "POST", headers: { origin: fixture.info.url, "content-type": "application/json" },
        body: JSON.stringify({ action: "enable", tenant: at ? "west" : "east" }) });
      return { status: res.status, body: await res.json() as Record<string, unknown> };
    }));
    expect(answers.map(answer => answer.status).sort()).toEqual([200, 409]);
    expect(answers.find(answer => answer.status === 409)!.body).toEqual({ error: "tenant_limit", limit: 2, used: 2 });
    expect(await admin("/api/license")).toMatchObject({ valid: true, tenants: 2, tenantsUsed: 2 });
  } finally { await fixture.close(); }
}, hostTimeout(120_000));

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
    // The Team Cloud is reached only through its edge, so the admin route needs its origin named.
    team: { id: "team-platform", name: "Platform", engine: "", env: { OMB_PLATFORM_ADMIN_ORIGIN: "https://" + CLOUD_HOST } },
  });
  try {
    const team = fixture.team!;
    const admin = (await team.pair({ email: "admin@platform.test", role: "admin" })).token!;
    const member = (await team.pair({ email: "member@platform.test", role: "member" })).token!;
    const bot = (await team.as(admin, "POST", "/api/bots", { name: "Support" })).body.bot;
    const path = "/api/bots/" + bot.id + "/bot-api";
    expect((await team.as(admin, "POST", path, { enabled: true })).status).toBe(200);
    // Through the edge with the Host it forwards; fetch can't set Host, so this goes by node:http.
    const viaEdge = (token: string, action: string, host = CLOUD_HOST) => new Promise<{ status: number; body: any }>((resolve, reject) => {
      const base = new URL(team.base), sent = JSON.stringify({ action });
      const call = httpRequest({ host: base.hostname, port: base.port, method: "POST", path: path + "/platform", headers: {
        host, origin: "https://" + host, "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https",
        authorization: "Bearer " + token, "content-type": "application/json", "content-length": Buffer.byteLength(sent),
      } }, res => {
        let text = "";
        res.setEncoding("utf8").on("data", chunk => { text += chunk; }).on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(text || "{}") }));
      });
      call.on("error", reject).end(sent);
    });
    const install = (token: string, action: string) => viaEdge(token, action);
    for (const host of ["127.0.0.1", "elsewhere.example.test"]) {
      expect(await viaEdge(admin, "enable", host)).toMatchObject({ status: 403, body: { error: "admin_origin_required" } });
    }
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

it.skipIf(!layer)("routes identical subject, resource and request IDs to different tenant bots and denies cross-tenant reads", async () => {
  const { fixture, create, admin } = await setup("happy", 2);
  try {
    const north = await create("North", "north");
    const south = await create("South", "south");
    // The Bot API card gets codes it never shows as words, and a view that hides the controls that can't work.
    expect(await admin(north.path, { enabled: false }, 409)).toEqual({ error: "tenant_bound" });
    expect(await admin(north.path + "/new-key", {}, 409)).toEqual({ error: "tenant_bound" });
    expect(await admin(north.path + "/acts-as-owner", { enabled: true }, 409)).toEqual({ error: "tenant_bound" });
    expect(await admin(north.path)).toMatchObject({ enabled: true, tenantBound: true });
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
    expect(await north.install("pause")).toMatchObject({ tenant: "north", paused: true });
    await expect(a.list()).rejects.toMatchObject({ status: 403, code: "paused" });
    expect((await b.list()).runs).toHaveLength(1);
    expect(await north.install("resume")).toMatchObject({ paused: false });
    expect((await a.list()).runs).toHaveLength(1);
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

it.skipIf(!layer)("provisions bots, controls same-tenant handoffs and runs private headless jobs", async () => {
  const { fixture, admin: bootstrap } = await setup("happy", 2);
  try {
    const label = "SDK operator";
    const { code } = await bootstrap("/api/auth/pairing", { label, scopes: ["admin", "client"], tokenTtlMs: 3_600_000 });
    const { token: operator } = await bootstrap("/api/auth/pair", { label, code });
    const admin = createAdminClient({ endpoint: fixture.info.url, token: operator });
    const create = async (id: string, tenant = "north") => {
      const { bot, installation } = await admin.bots.provision({ id, name: id, tenant, instructions: "Answer inventory questions." });
      expect(bot.id).toBe(id);
      const { endpoint, key } = installation;
      return { bot, installation, api: createPlatformClient({ endpoint, tenant, token: key }) };
    };
    const sales = await create("sales001");
    const stock = await create("stock001");
    const foreign = await create("sales002", "south");
    await expect(create("sales001")).rejects.toMatchObject({ status: 409 });
    await expect(admin.bots.update(sales.bot.id, { name: "Piper", instructions: "Summarize the enquiry." })).resolves.toMatchObject({ name: "Piper" });
    expect((await admin.bots.list()).some(bot => bot.name === "Piper")).toBe(true);
    await expect(admin.bots.remove(sales.bot.id)).rejects.toThrow("Decommission");
    const source = await sales.api.send({ ...context, message: "Find a car for Alex" }, request);
    const wait = { timeout: hostTimeout(30_000), interval: 120 };
    await expect.poll(() => sales.api.get(source.id), wait).toMatchObject({ status: "completed" });
    const handoff = { target: stock.installation.id, sourceRunId: source.id, instruction: "Check the model mentioned" };
    const ask = () => sales.api.delegate(handoff, { idempotencyKey: "stock-review" });
    await expect(ask()).rejects.toMatchObject({ status: 403 });
    await expect(stock.api.setSenders([foreign.installation.id])).rejects.toMatchObject({ status: 403 });
    await expect(stock.api.setSenders([stock.installation.id])).rejects.toMatchObject({ status: 403 });
    await stock.api.setSenders([sales.installation.id]);
    expect((await stock.api.senders()).senders).toEqual([sales.installation.id]);
    for (const token of [stock.installation.workerKey, stock.installation.monitorKey,
      (await stock.api.createSession({ ...context, permissions: ["read", "chat"] })).token]) {
      const restricted = createPlatformClient({ token, tenant: "north", endpoint: stock.installation.endpoint });
      await expect(restricted.setSenders([])).rejects.toMatchObject({ status: 403 });
    }
    const delegated = await ask();
    expect((await ask()).id).toBe(delegated.id);
    expect(delegated).toMatchObject({ ...context, delegation: { target: stock.installation.id, sourceRunId: source.id } });
    await expect.poll(() => sales.api.get(delegated.id), wait).toMatchObject({ status: "completed", reply: "hello from fake claude" });
    await expect(stock.api.get(delegated.id)).rejects.toMatchObject({ status: 404 });
    await expect(sales.api.delegate({ ...handoff, sourceRunId: delegated.id }, { idempotencyKey: "relay-again" })).rejects.toMatchObject({ status: 409 });
    await expect(sales.api.send({ ...context, message: "continue", parentId: delegated.id }, { idempotencyKey: "continue" })).rejects.toMatchObject({ status: 409 });
    await stock.api.setSenders([]);
    await expect(ask()).rejects.toMatchObject({ status: 403 });
    expect(await sales.api.get(delegated.id)).not.toHaveProperty("reply");
    await stock.api.setSenders([sales.installation.id]);
    await admin.bots.rotate(sales.bot.id, "north");
    expect((await stock.api.senders()).senders).toEqual([]);

    const room = await admin.teams.createRoom("Operations", [sales.bot.id, stock.bot.id]);
    expect(room.threadId).toBeTruthy();
    await admin.teams.send(room, "Report status", "room-message-001");
    await admin.tasks.wait(room.threadId, AbortSignal.timeout(hostTimeout(40_000)));
    const bot = await admin.bots.create({ name: "Research", computer: "browser" });
    expect(bot.computer).toBe("browser");
    await admin.connections.setAccess(bot.id, { apps: { gmail: "read" }, mcpServers: [] });
    await admin.connections.setAccess(bot.id, { apps: {}, mcpServers: [] });
    await admin.connections.addMcp("stock", "https://stock.example.test/mcp");
    const inventory = () => admin.connections.mcp(bot.id).then(servers => servers.find(server => server.name === "stock"));
    expect(await inventory()).toMatchObject({ enabled: false, on: false });
    await admin.connections.setMcpEnabled("stock", true);
    expect(await inventory()).toMatchObject({ enabled: true, on: false });
    await admin.connections.setAccess(bot.id, { apps: {}, mcpServers: ["stock"] });
    expect(await inventory()).toMatchObject({ enabled: true, on: true });
    await admin.connections.setMcpEnabled("stock", false);
    expect(await inventory()).toMatchObject({ enabled: false, on: false });
    await admin.connections.setAccess(bot.id, { apps: {}, mcpServers: [] });
    expect((await admin.connections.apps()).configured).toBe(false);
    const scheduled = await admin.routines.schedule(bot.id, "Weekly review", "Prepare status", "0 10 * * 1", "UTC");
    await admin.routines.remove(scheduled.routine.id);
    const start = () => admin.tasks.start(bot.id, "Summarise the sample product page", { requestId: "product-page-0001" });
    const { threadId } = await start();
    const job = await admin.tasks.wait(threadId, AbortSignal.timeout(hostTimeout(40_000)));
    expect(job.state).toBe("completed");
    expect((await start()).threadId).toBe(threadId);
    const messages = (await admin.tasks.messages(threadId)).messages;
    expect(messages.filter(message => message.role === "user")).toHaveLength(1);
    expect((await admin.computers.attach(bot.id, "boat")).computer).toBe("cloud");
    expect(await admin.computers.status(bot.id)).toMatchObject({ configured: false });
    await admin.computers.attach(bot.id, "off");
    await admin.bots.remove(bot.id);
    await admin.bots.disable(foreign.bot.id, "south");
    await expect(foreign.api.list()).rejects.toMatchObject({ status: 401 });
    await admin.bots.remove(foreign.bot.id);
    expect((await admin.bots.list()).some(item => item.id === bot.id)).toBe(false);
  } finally { await fixture.close(); }
}, hostTimeout(150_000));
